import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const TERMINAL_STATE_NAME_RE = /(?:terminated|completed|settled|closed|cancelled|canceled|failed|rejected|confirmed|succeeded|sent|deleted|archived|expired|done|finished|final|cleared|timedOut)$/iu;

function renderMachineMermaid(m) {
  const lines = ['```mermaid', 'stateDiagram-v2', `  [*] --> ${m.initialState}`];
  const crossEdges = m.transitions.filter(t => t.from !== t.to);
  for (const t of crossEdges) {
    lines.push(`  ${t.from} --> ${t.to} : ${t.command} / ${t.event}`);
  }
  const isTerminalBool = m.stateSpaceKind === 'boolean' && TERMINAL_STATE_NAME_RE.test(m.stateField ?? '');
  for (const d of m.reachability.deadEndStates) {
    if (TERMINAL_STATE_NAME_RE.test(d) || (isTerminalBool && d === 'true')) lines.push(`  ${d} --> [*]`);
  }
  lines.push('```');
  return lines;
}

function formatCommandCellBadge(cell) {
  if (cell.status === 'unhandled') return '**UNHANDLED**';
  if (cell.status === 'noop') return 'NOOP';
  if (cell.status === 'reject') return `REJECT (${cell.rejectCodes.join(', ')})`;
  if (cell.status === 'emit') return `EMIT ${cell.emittedEvents.join(', ')} → ${cell.nextStates.join('|')}`;
  const parts = [];
  if (cell.emittedEvents.length > 0) parts.push(`EMIT ${cell.emittedEvents.join(', ')} → ${cell.nextStates.join('|')}`);
  if (cell.noopRuleIds.length > 0) parts.push('NOOP');
  if (cell.rejectCodes.length > 0) parts.push(`REJECT (${cell.rejectCodes.join(', ')})`);
  return parts.join(' / ');
}

function renderMachineSectionMd(m) {
  const lines = [
    `## ${m.id} (\`${m.stateSpaceKind}\`, initial: \`${m.initialState}\`)`,
    '',
    `- **States**: ${m.summary.stateCount} total · ${m.summary.reachableStateCount} reachable · ${m.summary.unreachableStateCount} unreachable`,
    `- **State × Command**: ${m.summary.handledCommandCells}/${m.summary.totalCommandCells} handled (${m.summary.commandMatrixCoveragePct}%) · unhandledReachable=${m.summary.unhandledReachableCells}`,
    `- **Dead-Ends**: ${m.reachability.deadEndStates.join(', ') || 'none'} (suspicious non-terminal: ${m.reachability.suspiciousDeadEnds.join(', ') || 'none'})`,
    '',
    ...renderMachineMermaid(m),
    '',
    '### State × Command Matrix',
    '',
    `| State | ${m.commands.join(' | ')} |`,
    `| :--- | ${m.commands.map(() => ':---').join(' | ')} |`,
  ];
  const cellMap = new Map(m.commandMatrix.map(c => [`${c.state}::${c.command}`, c]));
  const reachSet = new Set(m.reachability.reachableStates);
  for (const s of m.states) {
    const tag = reachSet.has(s) ? `\`${s}\`` : `\`${s}\` *(unreachable)*`;
    const rowCells = m.commands.map(cmd => formatCommandCellBadge(cellMap.get(`${s}::${cmd}`)));
    lines.push(`| ${tag} | ${rowCells.join(' | ')} |`);
  }
  lines.push('', '### Event Fold Transitions', '', '| Event | Fold Kind | Next State | Source Rules |', '| :--- | :---: | :---: | :--- |');
  for (const ef of m.eventFolds) {
    lines.push(`| \`${ef.event}\` | \`${ef.foldKind}\` | ${ef.nextState ? `\`${ef.nextState}\`` : '—'} | ${ef.sourceRuleIds.join(', ') || '—'} |`);
  }
  lines.push('');
  return lines;
}

export function renderStateEventMatrixMarkdownV2(report) {
  const sha = report.canonicalSha256 ? report.canonicalSha256.slice(0, 12) : 'n/a';
  const s = report.summary;
  const lines = [
    `# Layer 3 Completeness — Exhaustive State × Event / Command Matrix (${report.system}/${report.context})`,
    '',
    `> Read-only lifecycle exhaustion report generated from Canonical Model v2 (\`canonicalSha256: ${sha}\`). Non-blocking (exit 0).`,
    '',
    '## Summary',
    '',
    '| Metric | Value |',
    '| :--- | :--- |',
    `| Aggregates Analyzed | ${s.aggregateCount} (${s.stateMachineCount} finite state machines, ${s.unenumerableAggregateCount} unenumerable) |`,
    `| States | ${s.totalStates} total · ${s.unreachableStates} unreachable · ${s.suspiciousDeadEnds} suspicious non-terminal dead-ends |`,
    `| State × Command Coverage | ${s.handledCommandCells}/${s.totalCommandCells} (${s.commandMatrixCoveragePct}%) · unhandledReachable=${s.unhandledReachableCells} |`,
    `| Named Gaps | ${s.totalNamedGaps} |`,
    '',
  ];
  if (report.gaps.length > 0) {
    lines.push('## Named Lifecycle Gaps', '', '| Severity | Category | Target | Owner | Detail |', '| :---: | :--- | :--- | :--- | :--- |');
    for (const g of report.gaps) {
      lines.push(`| \`${g.severity}\` | \`${g.category}\` | \`${g.target}\` | ${g.owner} | ${g.detail} |`);
    }
    lines.push('');
  }
  for (const m of report.machines) lines.push(...renderMachineSectionMd(m));
  if (report.unenumerableAggregates.length > 0) {
    lines.push('## Unenumerable Aggregates (No Finite Enum/Boolean State Field)', '', '| Aggregate | Commands | Events | Reason |', '| :--- | :---: | :---: | :--- |');
    for (const u of report.unenumerableAggregates) {
      lines.push(`| \`${u.aggregate}\` | ${u.commandCount} | ${u.eventCount} | ${u.reason} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function renderStateEventMatrixHumanV2(report) {
  const s = report.summary;
  const lines = [
    `[STATE-MATRIX] ${report.system}/${report.context} (read-only, ${s.totalNamedGaps} named gap(s))`,
    `  machines    : ${s.stateMachineCount} finite (${s.unenumerableAggregateCount} unenumerable aggregates)`,
    `  states      : ${s.totalStates} total | unreachable=${s.unreachableStates}, suspiciousDeadEnds=${s.suspiciousDeadEnds}`,
    `  cmd matrix  : ${s.handledCommandCells}/${s.totalCommandCells} handled (${s.commandMatrixCoveragePct}%) | unhandledReachable=${s.unhandledReachableCells}`,
  ];
  for (const m of report.machines) {
    lines.push(`  - ${m.id} (${m.stateSpaceKind}, init=${m.initialState}): states=${m.summary.reachableStateCount}/${m.summary.stateCount} reachable, cmds=${m.summary.handledCommandCells}/${m.summary.totalCommandCells} (${m.summary.commandMatrixCoveragePct}%), unhandledReachable=${m.summary.unhandledReachableCells}`);
  }
  if (report.gaps.length > 0) {
    lines.push('  top gaps:');
    for (const g of report.gaps.slice(0, 15)) {
      lines.push(`    - [${g.severity}] (${g.category}) ${g.target} [owner: ${g.owner}]: ${g.detail}`);
    }
    if (report.gaps.length > 15) {
      lines.push(`    ... and ${report.gaps.length - 15} more (see JSON/Markdown output for full inventory)`);
    }
  }
  return lines.join('\n');
}

export function writeStateEventMatrixFiles(report, { outJson = null, outMd = null } = {}) {
  const written = {};
  if (outJson) {
    const absJson = resolve(outJson);
    mkdirSync(dirname(absJson), { recursive: true });
    writeFileSync(absJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    written.outJson = absJson;
  }
  if (outMd) {
    const absMd = resolve(outMd);
    mkdirSync(dirname(absMd), { recursive: true });
    writeFileSync(absMd, renderStateEventMatrixMarkdownV2(report), 'utf8');
    written.outMd = absMd;
  }
  return written;
}
