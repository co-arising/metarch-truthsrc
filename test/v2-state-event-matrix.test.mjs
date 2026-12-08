import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildStateEventMatrixV2,
  evaluateGuardForStateValue,
  evaluateStateMatrixGateV2,
  renderStateEventMatrixHumanV2,
  renderStateEventMatrixMarkdownV2,
  writeStateEventMatrixFiles,
} from '../lib/v2/state-event-matrix.mjs';
import { emitSignoffDocs } from '../lib/v2/signoff.mjs';
import { stateMatrixV2Cli } from '../lib/v2/cli.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(REPO_ROOT, 'bin', 'truthsrc.js');

const mem = (obj, field) => ({ kind: 'member', object: { kind: 'var', name: obj }, field });
const str = value => ({ kind: 'string', value });
const bool = value => ({ kind: 'boolean', value });
const eq = (left, right) => ({ kind: 'compare', op: '==', left, right });
const neq = (left, right) => ({ kind: 'compare', op: '!=', left, right });
const and = (left, right) => ({ kind: 'binary', op: 'and', left, right });
const or = (left, right) => ({ kind: 'binary', op: 'or', left, right });
const not = argument => ({ kind: 'not', argument });

function makeFixtureCanonical() {
  return {
    schemaVersion: 'co-arising.canonical-v2/v1',
    system: 'parcel-ops',
    context: 'fulfillment',
    canonicalSha256: 'c'.repeat(64),
    structures: {
      aggregates: [
        {
          name: 'Ticket',
          stateFields: [
            {
              name: 'status',
              type: 'String',
              defaultValue: 'open',
              resolvedType: { kind: 'string', enumValues: ['open', 'in_progress', 'paused', 'closed', 'archived'] },
            },
            {
              name: 'emptyEnum',
              resolvedType: { kind: 'string', enumValues: [] },
            },
          ],
          commands: [
            { name: 'StartWork' },
            { name: 'PauseWork' },
            { name: 'CloseTicket' },
            { name: 'AddNote' },
            { name: 'GhostCommand' },
          ],
          events: [
            { name: 'WorkStarted' },
            { name: 'WorkPaused' },
            { name: 'TicketClosed' },
            { name: 'NoteAdded' },
            { name: 'UnfoldedEvent' },
          ],
        },
        {
          name: 'DualEnumAgg',
          stateFields: [
            { name: 'payStatus', initial: 'paid', resolvedType: { kind: 'string', enumValues: ['pending', 'paid'] } },
            { name: 'shipStatus', defaultValue: 'invalid_default', resolvedType: { kind: 'string', enumValues: ['queued', 'shipped'] } },
            { name: 'nullDefStatus', defaultValue: null, resolvedType: { kind: 'string', enumValues: ['s1', 's2'] } },
          ],
          commands: [{ name: 'Pay' }],
          events: [{ name: 'Paid' }, { name: 'OrphanNoFold' }],
        },
        {
          name: 'LockFlag',
          stateFields: [
            { name: 'locked', defaultValue: true, resolvedType: { kind: 'bool' } },
            { name: 'verified', initial: 'true', resolvedType: { kind: 'bool' } },
            { name: 'flagged', defaultValue: false, resolvedType: { kind: 'bool' } },
          ],
          commands: [{ name: 'Unlock' }],
          events: [{ name: 'Unlocked' }],
        },
        {
          name: 'Router',
          stateFields: [
            { name: 'stage', defaultValue: 'draft', resolvedType: { kind: 'string', enumValues: ['draft', 'routed'] } },
          ],
          commands: [{ name: 'Jump' }],
          events: [{ name: 'Jumped' }],
        },
        {
          name: 'MetricCounter',
          stateFields: [{ name: 'count', resolvedType: { kind: 'int' } }],
          commands: [{ name: 'Increment' }],
          events: [{ name: 'Incremented' }],
        },
      ],
      readModels: [],
      stories: [],
      journeys: [],
      ports: [],
      valueObjects: [],
      externalSystems: [],
    },
    behaviors: [
      {
        layer: 'application',
        kind: 'story',
        target: 'Ticket.StartWork',
        rules: [{ id: 'APP_IGNORED', command: 'StartWork', guard: null, actions: [{ kind: 'emit', modality: 'SHALL', event: 'WorkStarted' }] }],
      },
      {
        layer: 'domain',
        kind: 'slice',
        target: 'Ticket.StartWork',
        hitPolicy: 'first-hit',
        rules: [
          {
            id: 'SW_OPEN',
            command: 'StartWork',
            guard: eq(mem('ticket', 'status'), str('open')),
            actions: [{ kind: 'emit', modality: 'SHALL', event: 'WorkStarted' }],
          },
          {
            id: 'SW_SHADOWED',
            command: 'StartWork',
            guard: eq(mem('ticket', 'status'), str('open')),
            actions: [{ kind: 'reject', modality: 'SHALL', code: 'SHOULD_BE_SHADOWED' }],
          },
          {
            id: 'SW_ALREADY',
            command: 'StartWork',
            guard: eq(mem('ticket', 'status'), str('in_progress')),
            actions: [{ kind: 'succeed-empty', modality: 'SHALL' }],
          },
          {
            id: 'SW_CLOSED',
            command: 'StartWork',
            guard: { kind: 'in', element: mem('ticket', 'status'), target: { kind: 'set', elements: [str('closed'), str('archived')] } },
            actions: [{ kind: 'reject', modality: 'SHALL', code: 'TICKET_CLOSED' }],
          },
        ],
      },
      {
        layer: 'domain',
        kind: 'slice',
        target: 'Ticket.PauseWork',
        rules: [
          {
            id: 'PW_OK',
            guard: and(eq(mem('ticket', 'status'), str('in_progress')), { kind: 'var', name: 'allowPause' }),
            actions: [{ kind: 'emit', modality: 'SHALL', event: 'WorkPaused' }],
          },
          {
            id: 'PW_DENY',
            guard: eq(mem('ticket', 'status'), str('in_progress')),
            actions: [{ kind: 'reject', modality: 'SHALL' }],
          },
          {
            id: 'PW_OTHER',
            guard: neq(mem('ticket', 'status'), str('in_progress')),
            actions: [{ kind: 'succeed-empty', modality: 'SHALL' }],
          },
        ],
      },
      {
        layer: 'domain',
        kind: 'slice',
        target: 'Ticket.CloseTicket',
        hitPolicy: 'collect',
        rules: [
          {
            id: 'CT_OK',
            command: 'CloseTicket',
            guard: eq(mem('ticket', 'status'), str('in_progress')),
            actions: [{ kind: 'emit', modality: 'SHALL', event: 'TicketClosed' }],
          },
          {
            id: 'CT_NOOP',
            command: 'CloseTicket',
            guard: eq(mem('ticket', 'status'), str('in_progress')),
            actions: [{ kind: 'succeed-empty', modality: 'SHALL' }],
          },
        ],
      },
      {
        layer: 'domain',
        kind: 'slice',
        target: 'Ticket.AddNote',
        rules: [
          {
            id: 'AN_ALL',
            command: 'AddNote',
            guard: null,
            actions: [{ kind: 'emit', modality: 'SHALL', event: 'NoteAdded' }],
          },
        ],
      },
      {
        layer: 'domain',
        kind: 'slice',
        target: 'DualEnumAgg.Pay',
        rules: [
          {
            id: 'PAY_OK',
            command: 'Pay',
            guard: eq(mem('d', 'payStatus'), str('pending')),
            actions: [{ kind: 'emit', modality: 'SHALL', event: 'Paid' }],
          },
        ],
      },
      {
        layer: 'domain',
        kind: 'slice',
        target: 'LockFlag.Unlock',
        rules: [
          {
            id: 'UL_LOCKED',
            command: 'Unlock',
            guard: mem('f', 'locked'),
            actions: [{ kind: 'emit', modality: 'SHALL', event: 'Unlocked' }],
          },
          {
            id: 'UL_OPEN',
            command: 'Unlock',
            guard: not(mem('f', 'locked')),
            actions: [{ kind: 'succeed-empty', modality: 'SHALL' }],
          },
        ],
      },
      {
        layer: 'domain',
        kind: 'slice',
        target: 'Router.Jump',
        rules: [
          {
            id: 'JUMP_ANY',
            command: 'Jump',
            guard: eq(str('draft'), { kind: 'var', name: 'stage' }),
            actions: [{ kind: 'emit', modality: 'SHALL', event: 'Jumped' }],
          },
        ],
      },
    ],
    eventFolds: [
      {
        aggregate: 'Ticket',
        event: 'WorkStarted',
        assignments: [{ target: { segments: ['state', 'status'], index: null }, value: str('in_progress') }],
        sourceRuleIds: ['SW_OPEN'],
      },
      {
        aggregate: 'Ticket',
        event: 'WorkPaused',
        assignments: [{ target: { segments: ['state', 'status'], index: null }, value: str('paused') }],
        sourceRuleIds: ['PW_OK'],
      },
      {
        aggregate: 'Ticket',
        event: 'TicketClosed',
        assignments: [{ target: { segments: ['state', 'status'], index: null }, value: str('closed') }],
        sourceRuleIds: ['CT_OK'],
      },
      {
        aggregate: 'Ticket',
        event: 'NoteAdded',
        assignments: [
          { target: {}, value: str('ignored') },
          { target: { segments: ['other', 'status'], index: null }, value: str('closed') },
          { target: { segments: ['state', 'status'], index: '0' }, value: str('closed') },
          { target: { segments: ['state', 'other'], index: null }, value: str('closed') },
          { target: { segments: ['otherField'], index: null }, value: str('closed') },
        ],
      },
      {
        aggregate: 'DualEnumAgg',
        event: 'Paid',
        assignments: [{ target: { segments: ['state', 'payStatus'], index: null }, value: str('paid') }],
        sourceRuleIds: ['PAY_OK'],
      },
      {
        aggregate: 'LockFlag',
        event: 'Unlocked',
        assignments: [{ target: { segments: ['state', 'locked'], index: null }, value: bool(false) }],
        sourceRuleIds: ['UL_LOCKED'],
      },
      {
        aggregate: 'Router',
        event: 'Jumped',
        assignments: [{ target: { segments: ['stage'], index: null }, value: { kind: 'var', name: 'targetStage' } }],
        sourceRuleIds: ['JUMP_ANY'],
      },
    ],
    lineage: {},
    clozeSlots: [],
    verificationSummary: { behaviorCount: 7, deterministicCount: 7, clozeCount: 0 },
  };
}

describe('Layer 3 Completeness: State x Event / Command Exhaustion (#13C)', () => {
  it('evaluateGuardForStateValue implements exact 3-valued Kleene partial evaluation', () => {
    assert.equal(evaluateGuardForStateValue(null, 'status', 'open'), true);
    assert.equal(evaluateGuardForStateValue('non-obj', 'status', 'open'), true);
    assert.equal(evaluateGuardForStateValue(bool(true), 'status', 'open'), true);
    assert.equal(evaluateGuardForStateValue(bool(false), 'status', 'open'), false);

    assert.equal(evaluateGuardForStateValue(eq(mem('s', 'status'), str('open')), 'status', 'open'), true);
    assert.equal(evaluateGuardForStateValue(eq(mem('s', 'status'), str('open')), 'status', 'closed'), false);
    assert.equal(evaluateGuardForStateValue(eq(str('open'), { kind: 'var', name: 'status' }), 'status', 'open'), true);
    assert.equal(evaluateGuardForStateValue(eq(str('open'), { kind: 'var', name: 'other' }), 'status', 'open'), null);
    assert.equal(evaluateGuardForStateValue(eq(null, str('open')), 'status', 'open'), null);
    assert.equal(evaluateGuardForStateValue(eq(mem('s', 'status'), null), 'status', 'open'), null);
    assert.equal(evaluateGuardForStateValue(neq(mem('s', 'status'), str('open')), 'status', 'open'), false);
    assert.equal(evaluateGuardForStateValue(neq(mem('s', 'status'), str('open')), 'status', 'closed'), true);
    assert.equal(evaluateGuardForStateValue(eq(mem('s', 'other'), str('open')), 'status', 'open'), null);
    assert.equal(evaluateGuardForStateValue(eq(mem('s', 'status'), { kind: 'var', name: 'arg' }), 'status', 'open'), null);
    assert.equal(evaluateGuardForStateValue({ kind: 'compare', op: '<', left: mem('s', 'status'), right: str('open') }, 'status', 'open'), null);

    assert.equal(evaluateGuardForStateValue(not(eq(mem('s', 'status'), str('open'))), 'status', 'open'), false);
    assert.equal(evaluateGuardForStateValue(not(eq(mem('s', 'status'), str('open'))), 'status', 'closed'), true);
    assert.equal(evaluateGuardForStateValue(not({ kind: 'var', name: 'other' }), 'status', 'open'), null);

    const unk = { kind: 'var', name: 'other' };
    assert.equal(evaluateGuardForStateValue(and(bool(false), unk), 'status', 'open'), false);
    assert.equal(evaluateGuardForStateValue(and(unk, bool(false)), 'status', 'open'), false);
    assert.equal(evaluateGuardForStateValue(and(bool(true), bool(true)), 'status', 'open'), true);
    assert.equal(evaluateGuardForStateValue(and(bool(true), unk), 'status', 'open'), null);
    assert.equal(evaluateGuardForStateValue(or(bool(true), unk), 'status', 'open'), true);
    assert.equal(evaluateGuardForStateValue(or(unk, bool(true)), 'status', 'open'), true);
    assert.equal(evaluateGuardForStateValue(or(bool(false), bool(false)), 'status', 'open'), false);
    assert.equal(evaluateGuardForStateValue(or(bool(false), unk), 'status', 'open'), null);
    assert.equal(evaluateGuardForStateValue({ kind: 'binary', op: 'xor', left: bool(true), right: bool(false) }, 'status', 'open'), null);

    assert.equal(evaluateGuardForStateValue({ kind: 'in', element: mem('s', 'status'), target: { kind: 'set', elements: [str('a'), str('b')] } }, 'status', 'b'), true);
    assert.equal(evaluateGuardForStateValue({ kind: 'in', element: mem('s', 'status'), target: { kind: 'set', elements: [str('a'), str('b')] } }, 'status', 'c'), false);
    assert.equal(evaluateGuardForStateValue({ kind: 'in', element: mem('s', 'status'), target: { kind: 'set', elements: [str('a'), unk] } }, 'status', 'c'), null);
    assert.equal(evaluateGuardForStateValue({ kind: 'in', element: mem('s', 'other'), target: { kind: 'set', elements: [str('a')] } }, 'status', 'a'), null);
    assert.equal(evaluateGuardForStateValue({ kind: 'in', element: mem('s', 'status'), target: { kind: 'set', elements: 'bad' } }, 'status', 'a'), null);
    assert.equal(evaluateGuardForStateValue({ kind: 'in', element: mem('s', 'status'), target: { kind: 'interval' } }, 'status', 'a'), null);

    assert.equal(evaluateGuardForStateValue(mem('s', 'locked'), 'locked', 'true'), true);
    assert.equal(evaluateGuardForStateValue(mem('s', 'locked'), 'locked', 'false'), false);
    assert.equal(evaluateGuardForStateValue(mem('s', 'status'), 'status', 'open'), null);
    assert.equal(evaluateGuardForStateValue({ kind: 'call', name: 'fn' }, 'status', 'open'), null);
  });

  it('buildStateEventMatrixV2 computes matrices, shadowing, folds, reachability, traps, and deduplicated gaps', () => {
    const empty = buildStateEventMatrixV2({});
    assert.equal(empty.schemaVersion, 'co-arising.state-event-matrix/v1');
    assert.equal(empty.readOnly, true);
    assert.equal(empty.system, 'unknown');
    assert.equal(empty.context, 'core');
    assert.equal(empty.canonicalSha256, null);
    assert.equal(empty.summary.commandMatrixCoveragePct, 100);
    assert.equal(empty.summary.stateMachineCount, 0);
    assert.equal(empty.gaps.length, 0);

    const bareRes = buildStateEventMatrixV2({ structures: { aggregates: [{ name: 'BareAgg' }] } });
    assert.equal(bareRes.unenumerableAggregates[0].commandCount, 0);

    const report = buildStateEventMatrixV2(makeFixtureCanonical());
    assert.equal(report.summary.aggregateCount, 5);
    assert.equal(report.summary.stateMachineCount, 8);
    assert.equal(report.summary.unenumerableAggregateCount, 1);
    assert.deepEqual(report.unenumerableAggregates.map(u => u.aggregate), ['MetricCounter']);

    const ticket = report.machines.find(m => m.id === 'Ticket.status');
    assert.equal(ticket.initialState, 'open');
    assert.equal(ticket.summary.stateCount, 5);
    assert.equal(ticket.summary.reachableStateCount, 4);
    assert.equal(ticket.summary.unreachableStateCount, 1);
    assert.equal(ticket.summary.totalCommandCells, 25);
    assert.equal(ticket.summary.handledCommandCells, 15);
    assert.equal(ticket.summary.unhandledCommandCells, 10);
    assert.equal(ticket.summary.unhandledReachableCells, 8);
    assert.equal(ticket.summary.commandMatrixCoveragePct, 60);
    assert.equal(ticket.summary.deadEndCount, 2);
    assert.equal(ticket.summary.suspiciousDeadEndCount, 1);
    assert.equal(ticket.summary.missingFoldEventCount, 1);
    assert.deepEqual(ticket.reachability.reachableStates, ['open', 'in_progress', 'paused', 'closed']);
    assert.deepEqual(ticket.reachability.unreachableStates, ['archived']);
    assert.deepEqual(ticket.reachability.deadEndStates, ['paused', 'closed']);
    assert.deepEqual(ticket.reachability.suspiciousDeadEnds, ['paused']);

    // Verify first-hit unconditional shadowing: SW_SHADOWED must NOT fire in 'open'
    const startOpen = ticket.commandMatrix.find(c => c.state === 'open' && c.command === 'StartWork');
    assert.equal(startOpen.status, 'emit');
    assert.deepEqual(startOpen.emitRuleIds, ['SW_OPEN']);
    assert.deepEqual(startOpen.rejectRuleIds, []);
    assert.deepEqual(startOpen.nextStates, ['in_progress']);

    const startInProg = ticket.commandMatrix.find(c => c.state === 'in_progress' && c.command === 'StartWork');
    assert.equal(startInProg.status, 'noop');
    const startClosed = ticket.commandMatrix.find(c => c.state === 'closed' && c.command === 'StartWork');
    assert.equal(startClosed.status, 'reject');
    assert.deepEqual(startClosed.rejectCodes, ['TICKET_CLOSED']);
    const startPaused = ticket.commandMatrix.find(c => c.state === 'paused' && c.command === 'StartWork');
    assert.equal(startPaused.status, 'unhandled');

    // Conditional emit + reject (with default REJECTED code)
    const pauseInProg = ticket.commandMatrix.find(c => c.state === 'in_progress' && c.command === 'PauseWork');
    assert.equal(pauseInProg.status, 'conditional');
    assert.deepEqual(pauseInProg.rejectCodes, ['REJECTED']);

    // Collect hitPolicy collects both emit and noop even when first guard is unconditionally true
    const closeInProg = ticket.commandMatrix.find(c => c.state === 'in_progress' && c.command === 'CloseTicket');
    assert.equal(closeInProg.status, 'conditional');
    assert.deepEqual(closeInProg.emitRuleIds, ['CT_OK']);
    assert.deepEqual(closeInProg.noopRuleIds, ['CT_NOOP']);

    // In-place fold & missing fold in eventMatrix
    const noteFold = ticket.eventFolds.find(f => f.event === 'NoteAdded');
    assert.equal(noteFold.foldKind, 'in-place');
    assert.deepEqual(noteFold.sourceRuleIds, []);
    const noteOpen = ticket.eventMatrix.find(e => e.state === 'open' && e.event === 'NoteAdded');
    assert.equal(noteOpen.status, 'produces-in-place');
    assert.equal(noteOpen.nextState, 'open');
    const workStartedOpen = ticket.eventMatrix.find(e => e.state === 'open' && e.event === 'WorkStarted');
    assert.equal(workStartedOpen.status, 'produces-transition');
    assert.equal(workStartedOpen.nextState, 'in_progress');
    assert.ok(ticket.eventsNeverProducedInReachableState.includes('UnfoldedEvent'));

    // Dual-enum aggregate initialState resolution + missing-event-fold deduplication
    assert.equal(report.machines.find(m => m.id === 'DualEnumAgg.payStatus').initialState, 'paid');
    assert.equal(report.machines.find(m => m.id === 'DualEnumAgg.shipStatus').initialState, 'queued');
    assert.equal(report.machines.find(m => m.id === 'DualEnumAgg.nullDefStatus').initialState, 's1');
    const orphanFolds = report.gaps.filter(g => g.category === 'missing-event-fold' && g.target === 'DualEnumAgg.OrphanNoFold');
    assert.equal(orphanFolds.length, 1);

    // Boolean lifecycle machines (defaultValue=true, initial='true', defaultValue=false)
    const lockMach = report.machines.find(m => m.id === 'LockFlag.locked');
    assert.equal(lockMach.stateSpaceKind, 'boolean');
    assert.equal(lockMach.initialState, 'true');
    assert.deepEqual(lockMach.reachability.reachableStates, ['false', 'true']);
    assert.equal(report.machines.find(m => m.id === 'LockFlag.verified').initialState, 'true');
    assert.equal(report.machines.find(m => m.id === 'LockFlag.flagged').initialState, 'false');

    // Dynamic-transition fold reaches all declared states
    const routerMach = report.machines.find(m => m.id === 'Router.stage');
    assert.equal(routerMach.eventFolds[0].foldKind, 'dynamic-transition');
    assert.deepEqual(routerMach.reachability.reachableStates, ['draft', 'routed']);

    // Verify deterministic gap sort order (gap before warning, then category, then target)
    assert.equal(report.gaps[0].severity, 'gap');
    assert.equal(report.gaps[report.gaps.length - 1].severity, 'warning');
  });

  it('renders Markdown/human summaries across empty, small, and large reports, writes files, emits signoff, and runs CLI', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-state-matrix-'));
    try {
      // Empty report rendering (covers n/a sha, no gaps section, no unenumerable section, no top gaps)
      const emptyReport = buildStateEventMatrixV2({});
      const emptyMd = renderStateEventMatrixMarkdownV2(emptyReport);
      assert.match(emptyMd, /canonicalSha256: n\/a/u);
      assert.ok(!emptyMd.includes('## Named Lifecycle Gaps'));
      assert.ok(!emptyMd.includes('## Unenumerable Aggregates'));
      const emptyHuman = renderStateEventMatrixHumanV2(emptyReport);
      assert.ok(!emptyHuman.includes('top gaps:'));

      // Small report with 0 dead-ends and <= 15 gaps (no '... and N more')
      const smallCanon = {
        system: 'mini',
        context: 'core',
        structures: {
          aggregates: [{
            name: 'Toggle',
            stateFields: [{ name: 'mode', defaultValue: 'on', resolvedType: { kind: 'string', enumValues: ['on', 'off'] } }],
            commands: [{ name: 'Flip' }],
            events: [{ name: 'FlippedOn' }, { name: 'FlippedOff' }],
          }],
        },
        behaviors: [{
          layer: 'domain',
          kind: 'slice',
          target: 'Toggle.Flip',
          rules: [
            { id: 'R1', command: 'Flip', guard: eq(mem('t', 'mode'), str('on')), actions: [{ kind: 'emit', modality: 'SHALL', event: 'FlippedOff' }] },
            { id: 'R2', command: 'Flip', guard: eq(mem('t', 'mode'), str('off')), actions: [{ kind: 'emit', modality: 'SHALL', event: 'FlippedOn' }] },
          ],
        }],
        eventFolds: [
          { aggregate: 'Toggle', event: 'FlippedOff', assignments: [{ target: { segments: ['state', 'mode'], index: null }, value: str('off') }], sourceRuleIds: ['R1'] },
          { aggregate: 'Toggle', event: 'FlippedOn', assignments: [{ target: { segments: ['state', 'mode'], index: null }, value: str('on') }], sourceRuleIds: ['R2'] },
        ],
      };
      const smallReport = buildStateEventMatrixV2(smallCanon);
      const smallMd = renderStateEventMatrixMarkdownV2(smallReport);
      assert.match(smallMd, /Dead-Ends\*\*: none \(suspicious non-terminal: none\)/u);
      const smallHuman = renderStateEventMatrixHumanV2(smallReport);
      assert.ok(!smallHuman.includes('top gaps:'));
      assert.ok(!smallHuman.includes('... and'));

      const canonical = makeFixtureCanonical();
      const report = buildStateEventMatrixV2(canonical);
      const md = renderStateEventMatrixMarkdownV2(report);
      assert.match(md, /stateDiagram-v2/u);
      assert.match(md, /\[\*\] --> open/u);
      assert.match(md, /open --> in_progress : StartWork \/ WorkStarted/u);
      assert.ok(!md.includes('open --> open :'));
      assert.match(md, /closed --> \[\*\]/u);
      assert.ok(!md.includes('paused --> [*]'));
      assert.match(md, /`archived` \*\(unreachable\)\*/u);
      assert.match(md, /\*\*UNHANDLED\*\*/u);
      assert.match(md, /\| NOOP \|/u);
      assert.match(md, /REJECT \(TICKET_CLOSED\)/u);
      assert.match(md, /EMIT WorkStarted → in_progress/u);
      assert.match(md, /EMIT WorkPaused → paused \/ REJECT \(REJECTED\)/u);
      assert.match(md, /EMIT TicketClosed → closed \/ NOOP/u);
      assert.match(md, /`NoteAdded` \| `in-place` \| — \| —/u);
      assert.match(md, /`WorkStarted` \| `transition` \| `in_progress` \| SW_OPEN/u);
      assert.match(md, /Unenumerable Aggregates/u);
      assert.match(md, /MetricCounter/u);

      const human = renderStateEventMatrixHumanV2(report);
      assert.match(human, /\[STATE-MATRIX\] parcel-ops\/fulfillment/u);
      assert.match(human, /top gaps:/u);
      assert.match(human, /and \d+ more/u);

      const outJson = join(tmp, 'out', 'sm.json');
      const outMd = join(tmp, 'out', 'sm.md');
      const written = writeStateEventMatrixFiles(report, { outJson, outMd });
      assert.equal(written.outJson, outJson);
      assert.equal(written.outMd, outMd);
      assert.equal(existsSync(outJson), true);
      assert.equal(existsSync(outMd), true);
      assert.deepEqual(writeStateEventMatrixFiles(report), {});

      // Signoff auto-emission
      const signoffDir = join(tmp, 'signoff');
      const emitted = emitSignoffDocs(canonical, signoffDir);
      assert.ok(emitted.some(e => e.kind === 'signoff-state-event-matrix-json'));
      assert.ok(emitted.some(e => e.kind === 'signoff-state-event-matrix-md'));
      assert.equal(existsSync(join(signoffDir, 'state-event-matrix.json')), true);
      assert.equal(existsSync(join(signoffDir, 'state-event-matrix.md')), true);

      // CLI handler & bin/truthsrc.js subprocess
      const canonPath = join(tmp, '.truthsrc', 'canonical-v2.json');
      mkdirSync(join(tmp, '.truthsrc'), { recursive: true });
      writeFileSync(canonPath, `${JSON.stringify(canonical, null, 2)}\n`, 'utf8');

      const cliRes = stateMatrixV2Cli(['--root', tmp, '--format', 'human', '--out', join(tmp, 'cli.json'), '--out-md', join(tmp, 'cli.md')]);
      assert.equal(cliRes.format, 'human');
      assert.equal(existsSync(join(tmp, 'cli.json')), true);
      assert.equal(existsSync(join(tmp, 'cli.md')), true);

      const binHuman = execFileSync(process.execPath, [BIN, 'state-matrix-v2', '--canonical', canonPath, '--format', 'human'], { encoding: 'utf8' });
      assert.match(binHuman, /\[STATE-MATRIX\] parcel-ops\/fulfillment/u);

      const binJson = JSON.parse(execFileSync(process.execPath, [BIN, 'state-matrix-v2', '--root', tmp], { encoding: 'utf8' }));
      assert.equal(binJson.schemaVersion, 'co-arising.state-event-matrix/v1');
      assert.equal(binJson.summary.stateMachineCount, 8);
      assert.equal(binJson.passed, true);
      assert.equal(binJson.gate.enabled, false);

      // OPT-Y4: opt-in strict CI gate flags
      const defaultGate = evaluateStateMatrixGateV2(report);
      assert.deepEqual(defaultGate, { enabled: false, passed: true, failures: [] });
      assert.deepEqual(
        evaluateStateMatrixGateV2(null, { failOnUnhandledReachable: true, failOnMissingFold: true }),
        { enabled: true, passed: true, failures: [] },
      );

      const cleanGate = evaluateStateMatrixGateV2(
        { summary: { unhandledReachableCells: 0 }, gaps: [] },
        { failOnUnhandledReachable: true, failOnMissingFold: true },
      );
      assert.deepEqual(cleanGate, { enabled: true, passed: true, failures: [] });

      const unhandledGate = evaluateStateMatrixGateV2(report, { failOnUnhandledReachable: true });
      assert.equal(unhandledGate.enabled, true);
      assert.equal(unhandledGate.passed, false);
      assert.equal(unhandledGate.failures.length, 1);
      assert.match(unhandledGate.failures[0], /unhandledReachableCells=\d+ \(e\.g\. [A-Za-z]/u);
      assert.equal(unhandledGate.failures[0].split(', ').length <= 5, true);

      const missingFoldGate = evaluateStateMatrixGateV2(report, { failOnMissingFold: true });
      assert.equal(missingFoldGate.enabled, true);
      assert.equal(missingFoldGate.passed, false);
      assert.equal(missingFoldGate.failures.length, 1);
      assert.match(missingFoldGate.failures[0], /missingEventFolds=\d+ \(e\.g\. [A-Za-z]/u);
      assert.equal(missingFoldGate.failures[0].includes('['), false);

      const bothGate = evaluateStateMatrixGateV2(report, { failOnUnhandledReachable: true, failOnMissingFold: true });
      assert.equal(bothGate.passed, false);
      assert.equal(bothGate.failures.length, 2);

      const strictCli = stateMatrixV2Cli(['--root', tmp, '--fail-on-unhandled-reachable', '--fail-on-missing-fold']);
      assert.equal(strictCli.passed, false);
      assert.equal(strictCli.gate.failures.length, 2);

      let strictExitCode = 0;
      try {
        execFileSync(process.execPath, [BIN, 'state-matrix-v2', '--root', tmp, '--fail-on-unhandled-reachable'], { encoding: 'utf8' });
      } catch (err) {
        strictExitCode = err.status;
      }
      assert.equal(strictExitCode, 1);

      const cleanCanonPath = join(tmp, 'clean-canonical.json');
      writeFileSync(cleanCanonPath, `${JSON.stringify({ system: 'ok', context: 'core', structures: { aggregates: [] }, behaviors: [], eventFolds: [] })}\n`, 'utf8');
      const cleanBinOut = JSON.parse(execFileSync(process.execPath, [BIN, 'state-matrix-v2', '--canonical', cleanCanonPath, '--fail-on-unhandled-reachable', '--fail-on-missing-fold'], { encoding: 'utf8' }));
      assert.equal(cleanBinOut.passed, true);
      assert.equal(cleanBinOut.gate.enabled, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Ring 5: skips immutable-config enum discriminators and treats terminal boolean flags (cleared/timedOut=true) as terminal', () => {
    const canonical = {
      system: 'ledger-ops',
      context: 'quota',
      canonicalSha256: 'ring5-state-matrix',
      structures: {
        aggregates: [
          {
            name: 'BatchRelease',
            stateFields: [
              {
                name: 'stageTag',
                defaultValue: 'pre',
                waiveLineage: { reason: 'immutable-config' },
                resolvedType: { kind: 'string', enumValues: ['pre', 'post', 'retry'] },
              },
              {
                name: 'legacyTag',
                defaultValue: 'v1',
                waiveLineage: 'immutable-config',
                resolvedType: { kind: 'string', enumValues: ['v1', 'v2'] },
              },
              {
                name: 'timedOut',
                defaultValue: false,
                resolvedType: { kind: 'bool' },
              },
            ],
            commands: [{ name: 'Expire' }],
            events: [{ name: 'Expired' }],
          },
          {
            name: 'LedgerPool',
            stateFields: [
              {
                name: 'cleared',
                defaultValue: false,
                resolvedType: { kind: 'bool' },
              },
            ],
            commands: [{ name: 'Clear' }],
            events: [{ name: 'Cleared' }],
          },
        ],
      },
      behaviors: [
        {
          layer: 'domain',
          kind: 'slice',
          target: 'BatchRelease.Expire',
          rules: [
            { id: 'BR_EXP', command: 'Expire', guard: not(mem('r', 'timedOut')), actions: [{ kind: 'emit', modality: 'SHALL', event: 'Expired' }] },
            { id: 'BR_ALREADY', command: 'Expire', guard: mem('r', 'timedOut'), actions: [{ kind: 'reject', modality: 'SHALL', code: 'ALREADY_EXPIRED' }] },
          ],
        },
        {
          layer: 'domain',
          kind: 'slice',
          target: 'LedgerPool.Clear',
          rules: [
            { id: 'LP_CLR', command: 'Clear', guard: not(mem('p', 'cleared')), actions: [{ kind: 'emit', modality: 'SHALL', event: 'Cleared' }] },
            { id: 'LP_ALREADY', command: 'Clear', guard: mem('p', 'cleared'), actions: [{ kind: 'reject', modality: 'SHALL', code: 'ALREADY_CLEARED' }] },
          ],
        },
      ],
      eventFolds: [
        {
          aggregate: 'BatchRelease',
          event: 'Expired',
          assignments: [{ target: { segments: ['state', 'timedOut'], index: null }, value: { kind: 'boolean', value: true } }],
          sourceRuleIds: ['BR_EXP'],
        },
        {
          aggregate: 'LedgerPool',
          event: 'Cleared',
          assignments: [{ target: { segments: ['state', 'cleared'], index: null }, value: { kind: 'boolean', value: true } }],
          sourceRuleIds: ['LP_CLR'],
        },
      ],
    };

    const report = buildStateEventMatrixV2(canonical);
    assert.deepEqual(report.machines.map(m => m.id), ['BatchRelease.timedOut', 'LedgerPool.cleared']);
    assert.equal(report.summary.unreachableStates, 0);
    assert.equal(report.summary.suspiciousDeadEnds, 0);
    assert.equal(report.summary.totalNamedGaps, 0);
    const md = renderStateEventMatrixMarkdownV2(report);
    assert.match(md, /true --> \[\*\]/u);
    assert.doesNotMatch(md, /false --> \[\*\]/u);

    // Negative boundary checks: false on a terminal boolean AND non-terminal enum state on a terminal-named field remain suspicious dead-ends
    const trapReport = buildStateEventMatrixV2({
      system: 'ledger-ops',
      context: 'quota',
      canonicalSha256: 'ring5-trap',
      structures: {
        aggregates: [
          {
            name: 'StuckPool',
            stateFields: [{ name: 'cleared', defaultValue: false, resolvedType: { kind: 'bool' } }],
            commands: [{ name: 'Ping' }],
            events: [],
          },
          {
            name: 'EnumCleared',
            stateFields: [{ name: 'cleared', defaultValue: 'pending', resolvedType: { kind: 'string', enumValues: ['pending', 'true'] } }],
            commands: [{ name: 'Flip' }],
            events: [{ name: 'Flipped' }],
          },
        ],
      },
      behaviors: [
        {
          layer: 'domain',
          kind: 'slice',
          target: 'EnumCleared.Flip',
          rules: [{ id: 'EC_FLIP', command: 'Flip', guard: eq(mem('e', 'cleared'), str('pending')), actions: [{ kind: 'emit', modality: 'SHALL', event: 'Flipped' }] }],
        },
      ],
      eventFolds: [
        {
          aggregate: 'EnumCleared',
          event: 'Flipped',
          assignments: [{ target: { segments: ['state', 'cleared'], index: null }, value: str('true') }],
          sourceRuleIds: ['EC_FLIP'],
        },
      ],
    });
    assert.deepEqual(trapReport.machines[0].reachability.suspiciousDeadEnds, ['false']);
    assert.deepEqual(trapReport.machines[1].reachability.suspiciousDeadEnds, ['true']);
    const trapMd = renderStateEventMatrixMarkdownV2(trapReport);
    assert.doesNotMatch(trapMd, /false --> \[\*\]/u);
    assert.doesNotMatch(trapMd, /true --> \[\*\]/u);
  });
});
