import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { applyStoryAndJourneyWiring } from '../lib/v2/story-wiring.mjs';

function makeWiringProject({ storyExtra = '', stageExtra = '', includeEventFlow = true }) {
  const root = mkdtempSync(join(tmpdir(), 'truthsrc-story-wiring-'));
  const structs = join(root, 'truth', 'structures');
  const behs = join(root, 'truth', 'behaviors');
  mkdirSync(structs, { recursive: true });
  mkdirSync(behs, { recursive: true });

  const eventFlowYaml = includeEventFlow
    ? `
eventFlow:
  timelines:
    - id: intake-main
      name: Intake Flow
      events:
        - event: Ticket.TicketOpened
          sequence: 1
          step: 1
`
    : '';

  writeFileSync(join(structs, 'context.yaml'), `
system: desk
context: tickets
roles:
  - name: Requester
    kind: human
aggregates:
  - name: Ticket
    id: ticketId
    aliases: [ticket]
    stateFields:
      - name: ticketId
        type: String
      - name: status
        type: String
        default: "NEW"
        enum: [NEW, OPEN]
    commands:
      - name: OpenTicket
        parameters:
          - ticketId: String
    events:
      - name: TicketOpened
        fields:
          - name: ticketId
            type: String
            source: cmd.ticketId
readModels:
  - name: TicketBoard
    sourceAggregate: Ticket
    sourceEvents: [TicketOpened]
    fields:
      - name: ticketId
        type: String
        source: aggregateIdentity
      - name: status
        type: String
        source: stateField:status
ports:
  - name: TicketApi
    kind: inbound
    operations:
      - name: openTicket
        parameters:
          - ticketId: String
stories:
  - name: SubmitTicket
    role: Requester
    dispatches: [Ticket.OpenTicket]
    views: [TicketBoard]
${storyExtra}
journeys:
  - id: desk-flow
    name: Desk Flow
    stages:
      - name: Intake
        stories: [SubmitTicket]
${stageExtra}
${eventFlowYaml}
`, 'utf8');

  writeFileSync(join(behs, 'ticket.domain.ears'), `
slice Ticket.OpenTicket

rules:
  [T_DUP] IF ticket.status != "NEW"
          WHEN OpenTicket
          THEN SHALL succeed-empty

  [T_OK]  WHILE ticket.status == "NEW"
          WHEN OpenTicket
          SHALL emit TicketOpened
          post:
            ticket.status' = "OPEN"
`, 'utf8');

  writeFileSync(join(behs, 'submit.integration.ears'), `
story SubmitTicket

rules:
  [S_OPEN] WHEN TicketApi.openTicket
           SHALL dispatch Ticket.OpenTicket
`, 'utf8');

  return root;
}

describe('story & journey wiring (#20)', () => {
  it('attaches valid readsViews and explicit stage timeline on compileCanonicalV2', () => {
    const root = makeWiringProject({
      storyExtra: '    readsViews: [TicketBoard, " TicketBoard ", ""]',
      stageExtra: '        timeline: intake-main',
    });
    try {
      const res = compileCanonicalV2({ truthRoot: join(root, 'truth') });
      assert.equal(res.passed, true, JSON.stringify(res.diagnostics));
      const story = res.canonical.structures.stories.find(s => s.name === 'SubmitTicket');
      assert.deepEqual(story.readsViews, ['TicketBoard']);
      const stage = res.canonical.structures.journeys[0].stages[0];
      assert.equal(stage.timeline, 'intake-main');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects undeclared readModel in story.readsViews with V2_STORY_UNKNOWN_READS_VIEW', () => {
    const root = makeWiringProject({
      storyExtra: '    readsViews: [MissingView]',
    });
    try {
      const res = compileCanonicalV2({ truthRoot: join(root, 'truth') });
      assert.equal(res.passed, false);
      const err = res.diagnostics.find(d => d.code === 'V2_STORY_UNKNOWN_READS_VIEW');
      assert.ok(err, 'expected V2_STORY_UNKNOWN_READS_VIEW diagnostic');
      assert.equal(err.severity, 'error');
      assert.match(err.message, /SubmitTicket/u);
      assert.match(err.message, /MissingView/u);
      assert.ok(err.file);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects undeclared timeline in journey stage with V2_JOURNEY_STAGE_UNKNOWN_TIMELINE', () => {
    const root = makeWiringProject({
      stageExtra: '        timeline: ghost-timeline',
    });
    try {
      const res = compileCanonicalV2({ truthRoot: join(root, 'truth') });
      assert.equal(res.passed, false);
      const err = res.diagnostics.find(d => d.code === 'V2_JOURNEY_STAGE_UNKNOWN_TIMELINE');
      assert.ok(err, 'expected V2_JOURNEY_STAGE_UNKNOWN_TIMELINE diagnostic');
      assert.equal(err.severity, 'error');
      assert.match(err.message, /Desk Flow/u);
      assert.match(err.message, /Intake/u);
      assert.match(err.message, /ghost-timeline/u);
      assert.ok(err.file);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts timeline matched by eventFlow timeline name and skips validation when eventFlow is absent', () => {
    const rootByName = makeWiringProject({
      stageExtra: '        timeline: "Intake Flow"',
      includeEventFlow: true,
    });
    const rootNoFlow = makeWiringProject({
      stageExtra: '        timeline: future-timeline',
      includeEventFlow: false,
    });
    try {
      const r1 = compileCanonicalV2({ truthRoot: join(rootByName, 'truth') });
      assert.equal(r1.passed, true, JSON.stringify(r1.diagnostics));
      assert.equal(r1.canonical.structures.journeys[0].stages[0].timeline, 'Intake Flow');

      const r2 = compileCanonicalV2({ truthRoot: join(rootNoFlow, 'truth') });
      assert.equal(r2.passed, true, JSON.stringify(r2.diagnostics));
      assert.equal(r2.canonical.structures.journeys[0].stages[0].timeline, 'future-timeline');
    } finally {
      rmSync(rootByName, { recursive: true, force: true });
      rmSync(rootNoFlow, { recursive: true, force: true });
    }
  });

  it('handles non-array readsViews, whitespace timelines, and empty stages cleanly', () => {
    const diagnostics = [];
    const normalizedStories = [{ name: 'A' }, { name: 'B' }];
    const normalizedJourneys = [
      { name: 'J1', stages: [{ name: 'S1' }, { name: 'S2' }, { name: 'S3' }] },
      { name: 'J2', stages: [] },
    ];
    applyStoryAndJourneyWiring({
      bag: {
        stories: [
          { name: 'A', readsViews: 'not-an-array', sourceFile: 'a.yaml' },
          { name: 'B', readsViews: ['  ', ''], sourceFile: 'b.yaml' },
        ],
        journeys: [
          {
            name: 'J1',
            sourceFile: 'j.yaml',
            stages: [
              { name: 'S1', timeline: 123 },
              { name: 'S2', timeline: '   ' },
              { name: 'S3', timeline: ' tl-1 ' },
            ],
          },
          { name: 'J2', sourceFile: 'j2.yaml' },
        ],
      },
      normalizedStories,
      normalizedJourneys,
      normalizedEventFlow: { timelines: [{ id: 'tl-1' }] },
      readModelMap: new Map(),
      diagnostics,
    });
    assert.equal(normalizedStories[0].readsViews, undefined);
    assert.equal(normalizedStories[1].readsViews, undefined);
    assert.equal(normalizedJourneys[0].stages[0].timeline, undefined);
    assert.equal(normalizedJourneys[0].stages[1].timeline, undefined);
    assert.equal(normalizedJourneys[0].stages[2].timeline, 'tl-1');
    assert.equal(diagnostics.length, 0);
  });
});
