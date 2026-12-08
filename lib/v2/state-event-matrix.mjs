// Layer 3 Completeness: Exhaustive (State x Command) & (State x Event) Lifecycle Matrix (#13C).
// Deterministically enumerates finite lifecycle state spaces (enum & boolean stateFields),
// evaluates EARS rule guards via 3-valued Kleene partial evaluation (with first-hit shadowing),
// extracts state transitions from canonical eventFolds, runs BFS reachability from initialState,
// and surfaces unhandled cells, unreachable states, suspicious non-terminal traps, and missing folds.
import {
  TERMINAL_STATE_NAME_RE,
  renderStateEventMatrixHumanV2,
  renderStateEventMatrixMarkdownV2,
  writeStateEventMatrixFiles,
} from './state-event-matrix/_internal/render.mjs';

export {
  renderStateEventMatrixHumanV2,
  renderStateEventMatrixMarkdownV2,
  writeStateEventMatrixFiles,
};

function pct(part, total) {
  if (total <= 0) return 100;
  return Number(((part / total) * 100).toFixed(2));
}

function uniqueSorted(items) {
  return [...new Set(items.filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function isStateFieldRef(node, fieldName) {
  if (!node || typeof node !== 'object') return false;
  if (node.kind === 'member' && node.field === fieldName) return true;
  if (node.kind === 'var' && node.name === fieldName) return true;
  return false;
}

function extractScalarLiteral(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.kind === 'string') return String(node.value);
  if (node.kind === 'boolean') return String(Boolean(node.value));
  return null;
}

function evalCompareGuard(node, fieldName, stateValue) {
  let lit = null;
  if (isStateFieldRef(node.left, fieldName)) lit = extractScalarLiteral(node.right);
  else if (isStateFieldRef(node.right, fieldName)) lit = extractScalarLiteral(node.left);
  if (lit === null) return null;
  const eq = String(stateValue) === lit;
  return node.op === '==' ? eq : !eq;
}

function evalInGuard(node, fieldName, stateValue) {
  if (!isStateFieldRef(node.element, fieldName)) return null;
  if (node.target?.kind !== 'set' || !Array.isArray(node.target.elements)) return null;
  let allLiteral = true;
  for (const el of node.target.elements) {
    const lit = extractScalarLiteral(el);
    if (lit === null) {
      allLiteral = false;
    } else if (lit === String(stateValue)) {
      return true;
    }
  }
  return allLiteral ? false : null;
}

function evalBinaryGuard(node, fieldName, stateValue) {
  const left = evaluateGuardForStateValue(node.left, fieldName, stateValue);
  const right = evaluateGuardForStateValue(node.right, fieldName, stateValue);
  if (node.op === 'and') {
    if (left === false || right === false) return false;
    if (left === true && right === true) return true;
    return null;
  }
  if (node.op === 'or') {
    if (left === true || right === true) return true;
    if (left === false && right === false) return false;
    return null;
  }
  return null;
}

/**
 * 3-valued Kleene partial evaluation of an EARS rule guard AST under `<fieldName> = <stateValue>`.
 * Returns `true` (guaranteed true), `false` (guaranteed false), or `null` (depends on other fields/params).
 */
export function evaluateGuardForStateValue(guardAst, stateFieldName, stateValue) {
  if (!guardAst || typeof guardAst !== 'object') return true;
  if (guardAst.kind === 'boolean') return Boolean(guardAst.value);
  if (guardAst.kind === 'not') {
    const inner = evaluateGuardForStateValue(guardAst.argument, stateFieldName, stateValue);
    return inner === null ? null : !inner;
  }
  if (guardAst.kind === 'binary') return evalBinaryGuard(guardAst, stateFieldName, stateValue);
  if (guardAst.kind === 'compare' && (guardAst.op === '==' || guardAst.op === '!=')) {
    return evalCompareGuard(guardAst, stateFieldName, stateValue);
  }
  if (guardAst.kind === 'in') return evalInGuard(guardAst, stateFieldName, stateValue);
  if (isStateFieldRef(guardAst, stateFieldName) && (stateValue === 'true' || stateValue === 'false')) {
    return stateValue === 'true';
  }
  return null;
}

function isImmutableConfigField(f) {
  const w = f?.waiveLineage;
  return w === 'immutable-config' || w?.reason === 'immutable-config';
}

function discoverAggregateStateSpaces(agg) {
  const fields = (agg.stateFields ?? []).filter(f => !isImmutableConfigField(f));
  const enumFields = fields.filter(f => Array.isArray(f.resolvedType?.enumValues) && f.resolvedType.enumValues.length > 0);
  if (enumFields.length > 0) {
    return enumFields.map(f => {
      const states = f.resolvedType.enumValues.map(String);
      const rawDef = f.defaultValue ?? f.initial;
      const initialState = rawDef !== undefined && rawDef !== null && states.includes(String(rawDef))
        ? String(rawDef)
        : states[0];
      return { fieldName: f.name, stateSpaceKind: 'enum', states, initialState };
    });
  }
  const boolFields = fields.filter(f => f.resolvedType?.kind === 'bool');
  return boolFields.map(f => {
    const rawDef = f.defaultValue ?? f.initial;
    const initialState = rawDef === true || rawDef === 'true' ? 'true' : 'false';
    return { fieldName: f.name, stateSpaceKind: 'boolean', states: ['false', 'true'], initialState };
  });
}

function extractFoldEffectOnField(fold, fieldName) {
  if (!fold) return { foldKind: 'missing-fold', nextState: null, sourceRuleIds: [] };
  let foldKind = 'in-place';
  let nextState = null;
  for (const assign of fold.assignments ?? []) {
    const segs = assign.target?.segments ?? [];
    const matchesField = !assign.target?.index && (
      (segs.length === 2 && segs[0] === 'state' && segs[1] === fieldName)
      || (segs.length === 1 && segs[0] === fieldName)
    );
    if (!matchesField) continue;
    const lit = extractScalarLiteral(assign.value);
    if (lit !== null) {
      foldKind = 'transition';
      nextState = lit;
    } else {
      foldKind = 'dynamic-transition';
      nextState = null;
    }
  }
  return { foldKind, nextState, sourceRuleIds: uniqueSorted(fold.sourceRuleIds ?? []) };
}

function indexDomainRulesByCommand(behaviors) {
  const byCmd = new Map();
  for (const beh of behaviors ?? []) {
    if (beh.layer !== 'domain' && beh.kind !== 'slice') continue;
    const aggName = String(beh.target ?? '').split('.')[0];
    if (!aggName) continue;
    for (const rule of beh.rules ?? []) {
      const cmdName = rule.command || String(beh.target ?? '').split('.')[1] || null;
      if (!cmdName) continue;
      const key = `${aggName}.${cmdName}`;
      if (!byCmd.has(key)) byCmd.set(key, []);
      byCmd.get(key).push({
        id: rule.id,
        guard: rule.guard ?? null,
        actions: rule.actions ?? [],
        hitPolicy: beh.hitPolicy || 'first-hit',
      });
    }
  }
  return byCmd;
}

function resolveEventTransitionTargets(foldInfo, currentState, allStates) {
  if (foldInfo?.foldKind === 'transition' && foldInfo.nextState !== null) return [foldInfo.nextState];
  if (foldInfo?.foldKind === 'dynamic-transition') return allStates;
  return [currentState];
}

function applyRuleActions(rule, state, foldByEvent, allStates, acc) {
  let emitted = false;
  let rejected = false;
  let nooped = false;
  for (const act of rule.actions) {
    if (act.modality !== 'SHALL') continue;
    if (act.kind === 'emit' && act.event) {
      emitted = true;
      acc.emittedEvents.push(act.event);
      acc.nextStates.push(...resolveEventTransitionTargets(foldByEvent.get(act.event), state, allStates));
    } else if (act.kind === 'reject') {
      rejected = true;
      acc.rejectCodes.push(act.code || 'REJECTED');
    } else if (act.kind === 'succeed-empty') {
      nooped = true;
    }
  }
  if (emitted) acc.emitRuleIds.push(rule.id);
  if (rejected) acc.rejectRuleIds.push(rule.id);
  if (nooped) acc.noopRuleIds.push(rule.id);
}

function classifyCellStatus(acc) {
  const hasEmit = acc.emitRuleIds.length > 0;
  const hasReject = acc.rejectRuleIds.length > 0;
  const hasNoop = acc.noopRuleIds.length > 0;
  const kindCount = Number(hasEmit) + Number(hasReject) + Number(hasNoop);
  if (kindCount > 1) return 'conditional';
  if (hasEmit) return 'emit';
  if (hasReject) return 'reject';
  if (hasNoop) return 'noop';
  return 'unhandled';
}

function evaluateStateCommandCell(state, rules, fieldName, foldByEvent, allStates) {
  const acc = {
    emitRuleIds: [],
    rejectRuleIds: [],
    noopRuleIds: [],
    emittedEvents: [],
    rejectCodes: [],
    nextStates: [],
  };
  let unconditionalHit = false;

  for (const rule of rules) {
    if (unconditionalHit && rule.hitPolicy !== 'collect') break;
    const verdict = evaluateGuardForStateValue(rule.guard, fieldName, state);
    if (verdict === false) continue;
    applyRuleActions(rule, state, foldByEvent, allStates, acc);
    if (verdict === true) unconditionalHit = true;
  }

  return {
    status: classifyCellStatus(acc),
    emitRuleIds: uniqueSorted(acc.emitRuleIds),
    rejectRuleIds: uniqueSorted(acc.rejectRuleIds),
    noopRuleIds: uniqueSorted(acc.noopRuleIds),
    emittedEvents: uniqueSorted(acc.emittedEvents),
    rejectCodes: uniqueSorted(acc.rejectCodes),
    nextStates: uniqueSorted(acc.nextStates),
  };
}

function computeReachability(initialState, states, transitions, { fieldName = '', stateSpaceKind = 'enum' } = {}) {
  const adj = new Map(states.map(s => [s, new Set()]));
  for (const t of transitions) {
    if (adj.has(t.from)) adj.get(t.from).add(t.to);
  }
  const reachable = new Set();
  const queue = [];
  if (adj.has(initialState)) {
    reachable.add(initialState);
    queue.push(initialState);
  }
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const nxt of adj.get(cur) ?? []) {
      if (!reachable.has(nxt) && adj.has(nxt)) {
        reachable.add(nxt);
        queue.push(nxt);
      }
    }
  }
  const reachableStates = states.filter(s => reachable.has(s));
  const unreachableStates = states.filter(s => !reachable.has(s));
  const deadEndStates = reachableStates.filter(s => [...(adj.get(s) ?? [])].filter(to => to !== s).length === 0);
  const isTerminalBool = stateSpaceKind === 'boolean' && TERMINAL_STATE_NAME_RE.test(fieldName);
  const suspiciousDeadEnds = deadEndStates.filter(s => !(TERMINAL_STATE_NAME_RE.test(s) || (isTerminalBool && s === 'true')));
  return { reachableStates, unreachableStates, deadEndStates, suspiciousDeadEnds };
}

function recordCellTransitions(state, cmd, emittedEvents, ctx) {
  for (const ev of emittedEvents) {
    const key = `${state}::${ev}`;
    if (!ctx.eventProducersByState.has(key)) ctx.eventProducersByState.set(key, new Set());
    ctx.eventProducersByState.get(key).add(cmd);
    const foldInfo = ctx.foldByEvent.get(ev);
    const targets = resolveEventTransitionTargets(foldInfo, state, ctx.allStates);
    for (const to of targets) {
      const tKey = `${state}->${to}:${cmd}/${ev}`;
      if (!ctx.seenTransitions.has(tKey)) {
        ctx.seenTransitions.add(tKey);
        ctx.transitions.push({
          from: state,
          to,
          command: cmd,
          event: ev,
          foldKind: foldInfo?.foldKind ?? 'missing-fold',
        });
      }
    }
  }
}

function buildCommandCellsAndTransitions(aggName, space, commands, rulesByCmd, foldByEvent) {
  const commandCells = [];
  const transitions = [];
  const seenTransitions = new Set();
  const eventProducersByState = new Map();
  const ctx = { eventProducersByState, foldByEvent, allStates: space.states, seenTransitions, transitions };

  for (const state of space.states) {
    for (const cmd of commands) {
      const rules = rulesByCmd.get(`${aggName}.${cmd}`) ?? [];
      const evalRes = evaluateStateCommandCell(state, rules, space.fieldName, foldByEvent, space.states);
      commandCells.push({ state, command: cmd, ...evalRes });
      recordCellTransitions(state, cmd, evalRes.emittedEvents, ctx);
    }
  }
  return { commandCells, transitions, eventProducersByState };
}

function classifyEventCellStatus(producers, foldKind) {
  if (producers.length === 0) return 'not-produced';
  if (foldKind === 'missing-fold') return 'produces-missing-fold';
  if (foldKind === 'transition' || foldKind === 'dynamic-transition') return 'produces-transition';
  return 'produces-in-place';
}

function resolveEventCellNextState(foldInfo, state) {
  if (foldInfo.foldKind === 'transition') return foldInfo.nextState;
  if (foldInfo.foldKind === 'in-place') return state;
  return null;
}

function buildEventMatrixCells(states, events, foldByEvent, eventProducersByState, reachableSet) {
  const eventCells = [];
  const eventsProducedInReachable = new Set();
  for (const state of states) {
    for (const ev of events) {
      const producers = uniqueSorted([...(eventProducersByState.get(`${state}::${ev}`) ?? [])]);
      const foldInfo = foldByEvent.get(ev);
      if (producers.length > 0 && reachableSet.has(state)) eventsProducedInReachable.add(ev);
      eventCells.push({
        state,
        event: ev,
        producedByCommands: producers,
        foldKind: foldInfo.foldKind,
        nextState: resolveEventCellNextState(foldInfo, state),
        status: classifyEventCellStatus(producers, foldInfo.foldKind),
      });
    }
  }
  return { eventCells, eventsProducedInReachable };
}

function appendMachineGaps(aggName, fieldName, findings, shared) {
  const prefix = `${aggName}.${fieldName}`;
  for (const c of findings.unhandledReachableCells) {
    shared.gaps.push({
      category: 'unhandled-state-command',
      severity: 'gap',
      target: `${prefix}[${c.state}] x ${c.command}`,
      detail: `reachable state "${c.state}" has neither an emit, idempotent noop, nor explicit reject rule for command ${c.command}`,
      owner: aggName,
    });
  }
  for (const s of findings.unreachableStates) {
    shared.gaps.push({
      category: 'unreachable-state',
      severity: 'warning',
      target: `${prefix}[${s}]`,
      detail: `declared state "${s}" is unreachable from initial state via declared eventFolds`,
      owner: aggName,
    });
  }
  for (const s of findings.suspiciousDeadEnds) {
    shared.gaps.push({
      category: 'suspicious-dead-end',
      severity: 'warning',
      target: `${prefix}[${s}]`,
      detail: `reachable non-terminal state "${s}" has no outgoing state transition`,
      owner: aggName,
    });
  }
  for (const ev of findings.missingFoldEvents) {
    const foldKey = `${aggName}.${ev}`;
    if (shared.seenMissingFoldKeys.has(foldKey)) continue;
    shared.seenMissingFoldKeys.add(foldKey);
    shared.gaps.push({
      category: 'missing-event-fold',
      severity: 'gap',
      target: foldKey,
      detail: `declared event ${ev} has no eventFolds entry defining its state transition`,
      owner: aggName,
    });
  }
  for (const ev of findings.eventsNeverProducedInReachableState) {
    shared.gaps.push({
      category: 'unreachable-event',
      severity: 'warning',
      target: `${prefix} -> ${ev}`,
      detail: `event ${ev} is never emitted in any reachable state of ${prefix}`,
      owner: aggName,
    });
  }
}

function analyzeSingleStateMachine(agg, space, shared) {
  const commands = (agg.commands ?? []).map(c => c.name);
  const events = (agg.events ?? []).map(e => e.name);
  const foldByEvent = new Map(events.map(ev => [ev, extractFoldEffectOnField(shared.foldMap.get(`${agg.name}.${ev}`), space.fieldName)]));

  const { commandCells, transitions, eventProducersByState } = buildCommandCellsAndTransitions(
    agg.name, space, commands, shared.rulesByCmd, foldByEvent,
  );
  const reach = computeReachability(space.initialState, space.states, transitions, {
    fieldName: space.fieldName,
    stateSpaceKind: space.stateSpaceKind,
  });
  const reachableSet = new Set(reach.reachableStates);
  const { eventCells, eventsProducedInReachable } = buildEventMatrixCells(
    space.states, events, foldByEvent, eventProducersByState, reachableSet,
  );

  const unhandledCells = commandCells.filter(c => c.status === 'unhandled');
  const unhandledReachableCells = unhandledCells.filter(c => reachableSet.has(c.state));
  const missingFoldEvents = events.filter(ev => foldByEvent.get(ev)?.foldKind === 'missing-fold');
  const eventsNeverProducedInReachableState = events.filter(ev => !eventsProducedInReachable.has(ev));

  appendMachineGaps(agg.name, space.fieldName, {
    unhandledReachableCells,
    unreachableStates: reach.unreachableStates,
    suspiciousDeadEnds: reach.suspiciousDeadEnds,
    missingFoldEvents,
    eventsNeverProducedInReachableState,
  }, shared);

  const totalCommandCells = commandCells.length;
  const handledCommandCells = totalCommandCells - unhandledCells.length;
  return {
    id: `${agg.name}.${space.fieldName}`,
    aggregate: agg.name,
    stateField: space.fieldName,
    stateSpaceKind: space.stateSpaceKind,
    initialState: space.initialState,
    states: space.states,
    commands,
    events,
    summary: {
      stateCount: space.states.length,
      reachableStateCount: reach.reachableStates.length,
      unreachableStateCount: reach.unreachableStates.length,
      totalCommandCells,
      handledCommandCells,
      unhandledCommandCells: unhandledCells.length,
      unhandledReachableCells: unhandledReachableCells.length,
      commandMatrixCoveragePct: pct(handledCommandCells, totalCommandCells),
      transitionCount: transitions.length,
      deadEndCount: reach.deadEndStates.length,
      suspiciousDeadEndCount: reach.suspiciousDeadEnds.length,
      missingFoldEventCount: missingFoldEvents.length,
    },
    reachability: reach,
    eventFolds: events.map(ev => ({ event: ev, ...foldByEvent.get(ev) })),
    transitions,
    commandMatrix: commandCells,
    eventMatrix: eventCells,
    eventsNeverProducedInReachableState,
  };
}

function summarizeReport(aggregates, machines, unenumerableAggregates, gaps) {
  const totalCells = machines.reduce((s, m) => s + m.summary.totalCommandCells, 0);
  const handledCells = machines.reduce((s, m) => s + m.summary.handledCommandCells, 0);
  return {
    aggregateCount: aggregates.length,
    stateMachineCount: machines.length,
    unenumerableAggregateCount: unenumerableAggregates.length,
    totalStates: machines.reduce((s, m) => s + m.summary.stateCount, 0),
    unreachableStates: machines.reduce((s, m) => s + m.summary.unreachableStateCount, 0),
    suspiciousDeadEnds: machines.reduce((s, m) => s + m.summary.suspiciousDeadEndCount, 0),
    totalCommandCells: totalCells,
    handledCommandCells: handledCells,
    unhandledCommandCells: totalCells - handledCells,
    unhandledReachableCells: machines.reduce((s, m) => s + m.summary.unhandledReachableCells, 0),
    commandMatrixCoveragePct: pct(handledCells, totalCells),
    totalNamedGaps: gaps.length,
  };
}

function makeUnenumerableEntry(agg) {
  return {
    aggregate: agg.name,
    commandCount: (agg.commands ?? []).length,
    eventCount: (agg.events ?? []).length,
    stateFieldCount: (agg.stateFields ?? []).length,
    reason: 'no finite enum or boolean lifecycle stateField declared',
  };
}

function compareGaps(a, b) {
  return a.severity.localeCompare(b.severity)
    || a.category.localeCompare(b.category)
    || a.target.localeCompare(b.target);
}

/**
 * Builds the Layer 3 exhaustive (State x Command) & (State x Event) lifecycle matrix report.
 * Strictly read-only (no gate block); surfaces every empty cell, unreachable state, trap, and missing fold.
 */
export function buildStateEventMatrixV2(canonical) {
  const doc = canonical ?? {};
  const aggregates = doc.structures?.aggregates ?? [];
  const shared = {
    rulesByCmd: indexDomainRulesByCommand(doc.behaviors),
    foldMap: new Map((doc.eventFolds ?? []).map(ef => [`${ef.aggregate}.${ef.event}`, ef])),
    gaps: [],
    seenMissingFoldKeys: new Set(),
  };
  const machines = [];
  const unenumerableAggregates = [];

  for (const agg of aggregates) {
    const spaces = discoverAggregateStateSpaces(agg);
    if (spaces.length === 0) {
      unenumerableAggregates.push(makeUnenumerableEntry(agg));
      continue;
    }
    for (const space of spaces) {
      machines.push(analyzeSingleStateMachine(agg, space, shared));
    }
  }

  shared.gaps.sort(compareGaps);
  return {
    schemaVersion: 'co-arising.state-event-matrix/v1',
    readOnly: true,
    system: doc.system ?? 'unknown',
    context: doc.context ?? doc.subdomain ?? 'core',
    canonicalSha256: doc.canonicalSha256 ?? null,
    summary: summarizeReport(aggregates, machines, unenumerableAggregates, shared.gaps),
    machines,
    unenumerableAggregates,
    gaps: shared.gaps,
  };
}

/**
 * Optional strict CI gate evaluator for state-matrix-v2 (OPT-Y4).
 * Default invocation keeps both flags false (read-only exit 0).
 */
export function evaluateStateMatrixGateV2(report, { failOnUnhandledReachable = false, failOnMissingFold = false } = {}) {
  const failures = [];
  const summary = report?.summary ?? {};
  const gaps = report?.gaps ?? [];
  if (failOnUnhandledReachable && (summary.unhandledReachableCells ?? 0) > 0) {
    const sample = gaps.filter(g => g.category === 'unhandled-state-command').slice(0, 5).map(g => g.target).join(', ');
    failures.push(`unhandledReachableCells=${summary.unhandledReachableCells} (e.g. ${sample})`);
  }
  const missingFoldGaps = gaps.filter(g => g.category === 'missing-event-fold');
  if (failOnMissingFold && missingFoldGaps.length > 0) {
    const sample = missingFoldGaps.slice(0, 5).map(g => g.target).join(', ');
    failures.push(`missingEventFolds=${missingFoldGaps.length} (e.g. ${sample})`);
  }
  return {
    enabled: Boolean(failOnUnhandledReachable || failOnMissingFold),
    passed: failures.length === 0,
    failures,
  };
}
