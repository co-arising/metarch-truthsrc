// Mutation killers for lib/v2/feature-map/_internal/causal-order.mjs (wave1 segment).
// Every assertion pins the exact story order so a flipped operator, dropped
// default, or inverted score term changes the observed sequence.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { orderStoriesCausally } from '../lib/v2/feature-map/_internal/causal-order.mjs';

const coord = (sequence, step = 0) => ({ sequence, step });
// Slices intentionally omit updatedReadModels/views/dispatchedCommands unless a
// test sets them: the ?? [] defaults are part of the behavior under test.
const slice = (name, extra = {}) => ({ name, ...extra });
const edge = (fromStory, toStory, extra = {}) => ({ fromStory, toStory, ...extra });
const names = result => result.map(s => s.name);
const order = (slices, stageStoryNames, edges = []) => names(orderStoriesCausally(slices, stageStoryNames, edges));

// Bidirectional pair with no coordinates: only the edge scores (and, on a tie,
// stageRank) decide which direction survives.
function pairOrder(fwd, rev, stageStoryNames) {
  return order(
    [slice('Alpha'), slice('Beta')],
    stageStoryNames,
    [edge('Alpha', 'Beta', fwd), edge('Beta', 'Alpha', rev)],
  );
}

describe('orderStoriesCausally: coordinates and base ordering', () => {
  test('empty and single-element inputs return as-is', () => {
    assert.deepEqual(order([], []), []);
    assert.deepEqual(order([slice('Alpha')], ['Alpha']), ['Alpha']);
  });

  test('sequence order wins over stage rank', () => {
    const slices = [slice('Beta', { firstEventCoord: coord(3) }), slice('Alpha', { firstEventCoord: coord(1) })];
    assert.deepEqual(order(slices, ['Beta', 'Alpha']), ['Alpha', 'Beta']);
  });

  test('step order breaks a sequence tie', () => {
    const slices = [slice('Beta', { firstEventCoord: coord(2, 5) }), slice('Alpha', { firstEventCoord: coord(2, 1) })];
    assert.deepEqual(order(slices, ['Beta', 'Alpha']), ['Alpha', 'Beta']);
  });

  test('equal coordinates fall back to stage rank', () => {
    const slices = [slice('Alpha', { firstEventCoord: coord(2, 1) }), slice('Beta', { firstEventCoord: coord(2, 1) })];
    assert.deepEqual(order(slices, ['Beta', 'Alpha']), ['Beta', 'Alpha']);
    assert.deepEqual(order(slices, ['Alpha', 'Beta']), ['Alpha', 'Beta']);
  });

  test('a slice with a coordinate precedes one without, regardless of stage rank', () => {
    assert.deepEqual(
      order([slice('Beta'), slice('Alpha', { firstEventCoord: coord(9) })], ['Beta', 'Alpha']),
      ['Alpha', 'Beta'],
    );
    assert.deepEqual(
      order([slice('Alpha'), slice('Beta', { firstEventCoord: coord(9) })], ['Alpha', 'Beta']),
      ['Beta', 'Alpha'],
    );
  });

  test('both coordinates missing falls back to stage rank, then name', () => {
    assert.deepEqual(order([slice('Alpha'), slice('Beta')], ['Beta', 'Alpha']), ['Beta', 'Alpha']);
    assert.deepEqual(order([slice('Beta'), slice('Alpha')], []), ['Alpha', 'Beta']);
  });

  test('missing stage rank defaults to 0 in base ordering', () => {
    // Zulu is unranked (0), Alpha is rank 1: Zulu first despite the name order.
    const slices = [slice('Alpha'), slice('Zulu')];
    assert.deepEqual(order(slices, ['Filler', 'Alpha']), ['Zulu', 'Alpha']);
    assert.deepEqual(order([...slices].reverse(), ['Filler', 'Alpha']), ['Zulu', 'Alpha']);
  });

  test('ready set is re-sorted by coordinate when a story unlocks', () => {
    const slices = [
      slice('Alpha', { firstEventCoord: coord(3) }),
      slice('Beta', { firstEventCoord: coord(1) }),
      slice('Gamma', { firstEventCoord: coord(2) }),
    ];
    assert.deepEqual(order(slices, ['Alpha', 'Beta', 'Gamma'], [edge('Beta', 'Alpha')]), ['Beta', 'Gamma', 'Alpha']);
  });
});

describe('orderStoriesCausally: bidirectional edge score arbitration', () => {
  test('explicit-relay source scores +100 and beats a plain reverse edge', () => {
    assert.deepEqual(pairOrder({ source: 'explicit-relay' }, {}, ['Beta', 'Alpha']), ['Alpha', 'Beta']);
    assert.deepEqual(pairOrder({}, { source: 'explicit-relay' }, ['Alpha', 'Beta']), ['Beta', 'Alpha']);
  });

  test('automated-policy kind scores +100', () => {
    assert.deepEqual(pairOrder({ kind: 'automated-policy' }, {}, ['Beta', 'Alpha']), ['Alpha', 'Beta']);
  });

  test('notification kind scores +100', () => {
    assert.deepEqual(pairOrder({ kind: 'notification' }, {}, ['Beta', 'Alpha']), ['Alpha', 'Beta']);
  });

  test('queueChange scores +10', () => {
    assert.deepEqual(pairOrder({ queueChange: { summary: 'moved' } }, {}, ['Beta', 'Alpha']), ['Alpha', 'Beta']);
  });

  test('filter scores +10', () => {
    assert.deepEqual(pairOrder({ filter: 'ready' }, {}, ['Beta', 'Alpha']), ['Alpha', 'Beta']);
  });

  test('confirmed scores +1', () => {
    assert.deepEqual(pairOrder({ confirmed: true }, {}, ['Beta', 'Alpha']), ['Alpha', 'Beta']);
  });

  test('score hierarchy: +100 beats +10 and +1 combined, +10 beats +1', () => {
    assert.deepEqual(
      pairOrder({ source: 'explicit-relay' }, { queueChange: { summary: 'x' }, confirmed: true }, ['Beta', 'Alpha']),
      ['Alpha', 'Beta'],
    );
    assert.deepEqual(
      pairOrder({ queueChange: { summary: 'x' } }, { confirmed: true }, ['Beta', 'Alpha']),
      ['Alpha', 'Beta'],
    );
  });

  test('confirmed breaks a +100 tie', () => {
    assert.deepEqual(
      pairOrder({ source: 'explicit-relay', confirmed: true }, { source: 'explicit-relay' }, ['Beta', 'Alpha']),
      ['Alpha', 'Beta'],
    );
  });

  test('equal scores fall back to stage rank', () => {
    assert.deepEqual(pairOrder({}, {}, ['Beta', 'Alpha']), ['Beta', 'Alpha']);
    assert.deepEqual(pairOrder({}, {}, ['Alpha', 'Beta']), ['Alpha', 'Beta']);
  });

  test('coordinate precedence contributes +/-1000 to the score', () => {
    // Alpha (seq 1) -> Beta (seq 2) is plain; the reverse bundle carries ten
    // explicit relays (+1000). Only the +1000/-1000 coordinate term keeps
    // Alpha->Beta. Gamma->Alpha makes the kept link observable: without it
    // Beta (coord) would emit before Gamma (no coordinate).
    const slices = [
      slice('Alpha', { firstEventCoord: coord(1) }),
      slice('Beta', { firstEventCoord: coord(2) }),
      slice('Gamma'),
    ];
    const edges = [
      edge('Alpha', 'Beta'),
      ...Array.from({ length: 10 }, () => edge('Beta', 'Alpha', { source: 'explicit-relay' })),
      edge('Gamma', 'Alpha'),
    ];
    assert.deepEqual(order(slices, ['Beta', 'Alpha', 'Gamma'], edges), ['Gamma', 'Alpha', 'Beta']);
  });

  test('missing coordinate contributes no score term', () => {
    // Alpha has a coordinate, Beta does not. The explicit reverse edge (+100)
    // must win over the plain forward edge; a phantom coordinate term for the
    // missing side would flip the winner.
    const slices = [slice('Alpha', { firstEventCoord: coord(1) }), slice('Beta')];
    const edges = [edge('Alpha', 'Beta'), edge('Beta', 'Alpha', { source: 'explicit-relay' })];
    assert.deepEqual(order(slices, ['Alpha', 'Beta'], edges), ['Beta', 'Alpha']);
  });

  test('equal-score tie with both stage ranks missing keeps neither direction', () => {
    // Gamma->Alpha is the observer: if both Alpha<->Beta directions were kept
    // they would form a cycle and emit after Gamma in the rest block.
    const slices = [slice('Alpha'), slice('Beta'), slice('Gamma')];
    const edges = [edge('Alpha', 'Beta'), edge('Beta', 'Alpha'), edge('Gamma', 'Alpha')];
    assert.deepEqual(order(slices, [], edges), ['Beta', 'Gamma', 'Alpha']);
  });

  test('equal-score tie uses default rank 0 for an unranked story', () => {
    // Middle is unranked (0), Aardvark is rank 1, Zulu rank 2. Middle->Aardvark
    // survives the tie; Zulu->Middle makes the chain observable.
    const slices = [slice('Middle'), slice('Aardvark'), slice('Zulu')];
    const edges = [edge('Middle', 'Aardvark'), edge('Aardvark', 'Middle'), edge('Zulu', 'Middle')];
    assert.deepEqual(order(slices, ['Filler', 'Aardvark', 'Zulu'], edges), ['Zulu', 'Middle', 'Aardvark']);
  });
});

describe('orderStoriesCausally: coordinate-reversed edges are dropped', () => {
  test('edge against coordinate order is dropped even when explicit', () => {
    const slices = [slice('Alpha', { firstEventCoord: coord(2) }), slice('Beta', { firstEventCoord: coord(1) })];
    assert.deepEqual(order(slices, ['Alpha', 'Beta'], [edge('Alpha', 'Beta', { source: 'explicit-relay' })]), ['Beta', 'Alpha']);
  });

  test('edge between equal coordinates is kept', () => {
    const slices = [slice('Alpha', { firstEventCoord: coord(1, 1) }), slice('Beta', { firstEventCoord: coord(1, 1) })];
    assert.deepEqual(order(slices, ['Beta', 'Alpha'], [edge('Alpha', 'Beta')]), ['Alpha', 'Beta']);
  });

  test('edge from a coordinate-less story to a coordinated one is kept', () => {
    const slices = [slice('Alpha'), slice('Beta', { firstEventCoord: coord(1) })];
    assert.deepEqual(order(slices, ['Beta', 'Alpha'], [edge('Alpha', 'Beta')]), ['Alpha', 'Beta']);
  });

  test('edge from a coordinated story to a coordinate-less one is kept', () => {
    const slices = [slice('Alpha', { firstEventCoord: coord(1) }), slice('Beta'), slice('Gamma')];
    const edges = [edge('Gamma', 'Alpha'), edge('Alpha', 'Beta')];
    assert.deepEqual(order(slices, ['Beta', 'Gamma', 'Alpha'], edges), ['Gamma', 'Alpha', 'Beta']);
  });

  test('self edges and edges naming unknown stories are ignored', () => {
    const edges = [
      edge('Alpha', 'Alpha', { source: 'explicit-relay' }),
      edge('Ghost', 'Alpha', { source: 'explicit-relay' }),
      edge('Alpha', 'Ghost', { source: 'explicit-relay' }),
    ];
    assert.deepEqual(order([slice('Alpha'), slice('Beta')], ['Beta', 'Alpha'], edges), ['Beta', 'Alpha']);
  });
});

describe('orderStoriesCausally: writer -> viewer precedence', () => {
  const writer = (name, extra = {}) => slice(name, { updatedReadModels: [{ name: 'PlanView' }], ...extra });
  const viewer = (name, extra = {}) => slice(name, { views: [{ name: 'PlanView' }], dispatchedCommands: [], ...extra });

  test('writer precedes viewer when neither has a coordinate', () => {
    assert.deepEqual(order([writer('Alpha'), viewer('Beta')], ['Beta', 'Alpha']), ['Alpha', 'Beta']);
  });

  test('writer with the same coordinate as the viewer still links', () => {
    const slices = [writer('Alpha', { firstEventCoord: coord(1, 2) }), viewer('Beta', { firstEventCoord: coord(1, 2) })];
    assert.deepEqual(order(slices, ['Beta', 'Alpha']), ['Alpha', 'Beta']);
  });

  test('writer earlier than viewer links', () => {
    const slices = [writer('Alpha', { firstEventCoord: coord(1) }), viewer('Beta', { firstEventCoord: coord(2) }), slice('Gamma')];
    assert.deepEqual(order(slices, ['Gamma', 'Beta', 'Alpha'], [edge('Gamma', 'Alpha')]), ['Gamma', 'Alpha', 'Beta']);
  });

  test('writer later than viewer does not link', () => {
    const slices = [writer('Alpha', { firstEventCoord: coord(5) }), viewer('Beta', { firstEventCoord: coord(1) })];
    assert.deepEqual(order(slices, ['Alpha', 'Beta']), ['Beta', 'Alpha']);
  });

  test('writer without coordinate links to a coordinated viewer', () => {
    const slices = [writer('Alpha'), viewer('Beta', { firstEventCoord: coord(1) })];
    assert.deepEqual(order(slices, ['Alpha', 'Beta']), ['Alpha', 'Beta']);
  });

  test('coordinated writer links to a coordinate-less viewer', () => {
    const slices = [writer('Alpha', { firstEventCoord: coord(1) }), viewer('Beta'), slice('Delta')];
    assert.deepEqual(order(slices, ['Beta', 'Delta', 'Alpha'], [edge('Delta', 'Alpha')]), ['Delta', 'Alpha', 'Beta']);
  });

  test('a story does not link to itself through its own read model', () => {
    const self = slice('Alpha', { updatedReadModels: [{ name: 'PlanView' }], views: [{ name: 'PlanView' }], dispatchedCommands: [] });
    assert.deepEqual(order([self, slice('Beta')], ['Alpha', 'Beta']), ['Alpha', 'Beta']);
  });

  test('existing reverse edge blocks the writer -> viewer link', () => {
    const slices = [viewer('Alpha'), writer('Beta')];
    assert.deepEqual(order(slices, ['Beta', 'Alpha'], [edge('Alpha', 'Beta')]), ['Alpha', 'Beta']);
  });

  test('viewer that dispatches commands is skipped', () => {
    const slices = [writer('Alpha'), viewer('Beta', { dispatchedCommands: ['DoThing'] })];
    assert.deepEqual(order(slices, ['Beta', 'Alpha']), ['Beta', 'Alpha']);
  });

  test('missing views/updatedReadModels/dispatchedCommands default to empty', () => {
    const slices = [
      slice('Alpha'),
      slice('Beta', { views: [{ name: 'PlanView' }] }),
      slice('Gamma', { updatedReadModels: [{ name: 'PlanView' }] }),
    ];
    assert.deepEqual(order(slices, ['Alpha', 'Beta', 'Gamma']), ['Alpha', 'Gamma', 'Beta']);
  });
});

describe('orderStoriesCausally: cycles', () => {
  test('cycle members emit after acyclic stories, sorted by base order', () => {
    const slices = [slice('Alpha'), slice('Beta'), slice('Gamma'), slice('Delta')];
    const edges = [edge('Alpha', 'Beta'), edge('Beta', 'Gamma'), edge('Gamma', 'Alpha')];
    assert.deepEqual(order(slices, ['Delta', 'Gamma', 'Beta', 'Alpha'], edges), ['Delta', 'Gamma', 'Beta', 'Alpha']);
  });

  test('pure cycle emits every story exactly once', () => {
    const slices = [slice('Alpha'), slice('Beta'), slice('Gamma')];
    const edges = [edge('Alpha', 'Beta'), edge('Beta', 'Gamma'), edge('Gamma', 'Alpha')];
    assert.deepEqual(order(slices, ['Gamma', 'Beta', 'Alpha'], edges), ['Gamma', 'Beta', 'Alpha']);
  });
});
