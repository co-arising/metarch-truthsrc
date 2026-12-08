// Markdown & human renderers for Layer 1 Completeness Report.

function renderSummaryTableMd(s) {
  return [
    '## 1. Executive Completeness Summary',
    '',
    '| Dimension | Covered / Total | Coverage | Named Gaps / Highlights |',
    '| :--- | :---: | :---: | :--- |',
    `| Commands ↔ Slices | ${s.commands.specified} / ${s.commands.total} | ${s.commands.coveragePct}% | unspecified=${s.commands.unspecified}, unusedProduces=${s.commands.unusedProduces} |`,
    `| Events ↔ Emit / Fold / Subscribe | ${s.events.emitted} / ${s.events.total} | ${s.events.coveragePct}% | unemitted=${s.events.unemitted}, unfolded=${s.events.unfolded}, unsubscribed=${s.events.unsubscribed}, orphan=${s.events.orphan} |`,
    `| State Fields (Active + Waived) | ${s.stateFields.active + s.stateFields.waived} / ${s.stateFields.total} | ${s.stateFields.coveragePct}% | dead=${s.stateFields.dead}, writeOnly=${s.stateFields.writeOnly}, unwritten=${s.stateFields.unwritten}, waived=${s.stateFields.waived} |`,
    ...(s.nestedStateFields?.total > 0
      ? [`| Nested State Fields (VO/Record Leaves) | ${s.nestedStateFields.active + s.nestedStateFields.waived} / ${s.nestedStateFields.total} | ${s.nestedStateFields.coveragePct}% | dead=${s.nestedStateFields.dead}, writeOnly=${s.nestedStateFields.writeOnly}, unwritten=${s.nestedStateFields.unwritten}, waived=${s.nestedStateFields.waived} |`]
      : []),
    `| Stories ↔ Slices ↔ Journeys | ${s.stories.specified} / ${s.stories.total - s.stories.deferred} | ${s.stories.coveragePct}% | narrativeOnly=${s.stories.narrativeOnly}, unplaced=${s.stories.unplaced}, waived=${s.stories.waived}, deferred=${s.stories.deferred} |`,
    `| ReadModels ↔ HTTP Routes | ${s.readModels.withHttpRoute} / ${s.readModels.total} | ${s.readModels.coveragePct}% | noHttpRoute=${s.readModels.withoutHttpRoute}, materialized=${s.readModels.materialized}, unsourced=${s.readModels.withUnsourcedFields} |`,
    `| Waivers (Risk Breakdown) | ${s.waivers.total} total | — | high=${s.waivers.highRisk}, medium=${s.waivers.mediumRisk}, low=${s.waivers.lowRisk} |`,
    `| Open Debt | ${s.openDebt.total} items | — | openHotspots=${s.openDebt.openHotspots} (blocking=${s.openDebt.blockingHotspots}), unverifiedExterns=${s.openDebt.unverifiedExterns}, undeclaredAuthz=${s.openDebt.undeclaredAuthzOperations} |`,
    ...(s.inputAndDispatchLineage?.total > 0
      ? [`| Input / Extern / Dispatch Field Gaps | ${s.inputAndDispatchLineage.total} items | — | unusedCmdParams=${s.inputAndDispatchLineage.unusedCommandParameters}, unusedPortParams=${s.inputAndDispatchLineage.unusedPortParameters}, unusedExternOutputs=${s.inputAndDispatchLineage.unusedExternOutputs}, unboundDispatch=${s.inputAndDispatchLineage.unboundDispatchParams} |`]
      : []),
    '',
  ];
}

function renderNamedGapsMd(gaps) {
  const lines = [`## 2. Named Gaps Inventory (${gaps.length})`, ''];
  if (gaps.length === 0) {
    lines.push('_No structural gaps detected._', '');
    return lines;
  }
  lines.push('| Severity | Category | Target | Owner | Detail |');
  lines.push('| :---: | :--- | :--- | :--- | :--- |');
  for (const g of gaps) {
    lines.push(`| \`${g.severity}\` | \`${g.category}\` | \`${g.target}\` | ${g.owner} | ${g.detail} |`);
  }
  lines.push('');
  return lines;
}

function renderCommandsMatrixMd(rows) {
  const lines = ['## 3. Command ↔ Slice Matrix', ''];
  if (rows.length === 0) return [...lines, '_No commands declared._', ''];
  lines.push('| Command | Status | Rules | Slices | Produces | Unused Produces |');
  lines.push('| :--- | :---: | :---: | :--- | :--- | :--- |');
  for (const r of rows) {
    lines.push(`| \`${r.key}\` | \`${r.status}\` | ${r.ruleCount} | ${r.slices.join(', ') || '—'} | ${r.produces.join(', ') || '—'} | ${r.unusedProduces.join(', ') || '—'} |`);
  }
  lines.push('');
  return lines;
}

function renderEventsMatrixMd(rows) {
  const lines = ['## 4. Event ↔ Produces ↔ Fold ↔ Subscriber Matrix', ''];
  if (rows.length === 0) return [...lines, '_No events declared._', ''];
  lines.push('| Event | Status | Emitted By | Fold Assigns | ReadModels | Policies / Sagas |');
  lines.push('| :--- | :---: | :--- | :---: | :--- | :--- |');
  for (const r of rows) {
    const reactive = [...r.policySubscribers, ...r.sagaSubscribers].join(', ') || '—';
    lines.push(`| \`${r.key}\` | \`${r.status}\` | ${r.emittedBy.join(', ') || '—'} | ${r.foldAssignments} | ${r.readModelSubscribers.join(', ') || '—'} | ${reactive} |`);
  }
  lines.push('');
  return lines;
}

function renderStateFieldsMatrixMd(rows) {
  const lines = ['## 5. State Field Read / Write / Island Matrix', ''];
  if (rows.length === 0) return [...lines, '_No state fields declared._', ''];
  lines.push('| State Field | Type | Read | Written | Status | Waiver Reason |');
  lines.push('| :--- | :--- | :---: | :---: | :---: | :--- |');
  for (const r of rows) {
    lines.push(`| \`${r.key}\` | \`${r.type}\` | ${r.read ? 'yes' : 'no'} | ${r.written ? 'yes' : 'no'} | \`${r.status}\` | ${r.waiverReason || '—'} |`);
  }
  lines.push('');
  return lines;
}

function renderNestedStateFieldsMatrixMd(rows) {
  if (!rows || rows.length === 0) return [];
  const lines = ['## 5b. Nested Record / VO State Field Matrix', ''];
  lines.push('| Nested State Field | Root Field | Depth | Type | Read | Written | Status | Waiver Reason |');
  lines.push('| :--- | :--- | :---: | :--- | :---: | :---: | :---: | :--- |');
  for (const r of rows) {
    lines.push(`| \`${r.key}\` | \`${r.rootField}\` | ${r.depth} | \`${r.type}\` | ${r.read ? 'yes' : 'no'} | ${r.written ? 'yes' : 'no'} | \`${r.status}\` | ${r.waiverReason || '—'} |`);
  }
  lines.push('');
  return lines;
}

function renderStoriesMatrixMd(rows) {
  const lines = ['## 6. Story ↔ Slice ↔ Journey Matrix', ''];
  if (rows.length === 0) return [...lines, '_No stories declared._', ''];
  lines.push('| Story | Status | Rules | Behavior File | Journey Stages |');
  lines.push('| :--- | :---: | :---: | :--- | :--- |');
  for (const r of rows) {
    lines.push(`| \`${r.name}\` | \`${r.status}\` | ${r.ruleCount} | ${r.behaviorFile || '—'} | ${r.stages.join(', ') || '—'} |`);
  }
  lines.push('');
  return lines;
}

function renderReadModelsMatrixMd(rows) {
  const lines = ['## 7. ReadModel ↔ Reachable HTTP Routes Matrix', ''];
  if (rows.length === 0) return [...lines, '_No readModels declared._', ''];
  lines.push('| ReadModel | Aggregate | Status | Materialized Views | Reachable HTTP Routes |');
  lines.push('| :--- | :--- | :---: | :--- | :--- |');
  for (const r of rows) {
    const routes = r.reachableHttpRoutes.map(rt => `\`${rt.method} ${rt.path}\` (${rt.via})`).join('<br>') || '—';
    lines.push(`| \`${r.name}\` | ${r.sourceAggregate || '—'} | \`${r.status}\` | ${r.materializedViews.join(', ') || '—'} | ${routes} |`);
  }
  lines.push('');
  return lines;
}

function renderWaiversMatrixMd(rows) {
  const lines = ['## 8. Waiver Details & Risk Classification', ''];
  if (rows.length === 0) return [...lines, '_No waivers declared._', ''];
  lines.push('| Target | Kind | Reason | Risk | Ref | Risk Basis |');
  lines.push('| :--- | :--- | :--- | :---: | :--- | :--- |');
  for (const r of rows) {
    lines.push(`| \`${r.target}\` | ${r.kind} | \`${r.reason}\` | \`${r.risk}\` | ${r.ref || '—'} | ${r.riskReason} |`);
  }
  lines.push('');
  return lines;
}

export function renderCompletenessMarkdownV2(report) {
  const sha = report.canonicalSha256 ? report.canonicalSha256.slice(0, 12) : 'n/a';
  return [
    `# Layer 1 Completeness Report — No Silent Gaps (${report.system}/${report.context})`,
    '',
    `> Read-only structural completeness report generated from Canonical Model v2 (\`canonicalSha256: ${sha}\`). Non-blocking (exit 0).`,
    '',
    ...renderSummaryTableMd(report.summary),
    ...renderNamedGapsMd(report.gaps),
    ...renderCommandsMatrixMd(report.matrices.commands),
    ...renderEventsMatrixMd(report.matrices.events),
    ...renderStateFieldsMatrixMd(report.matrices.stateFields),
    ...renderNestedStateFieldsMatrixMd(report.matrices.nestedStateFields),
    ...renderStoriesMatrixMd(report.matrices.stories),
    ...renderReadModelsMatrixMd(report.matrices.readModels),
    ...renderWaiversMatrixMd(report.matrices.waivers),
  ].join('\n');
}

export function renderCompletenessHumanV2(report) {
  const s = report.summary;
  const lines = [
    `[COMPLETENESS] ${report.system}/${report.context} (read-only, ${s.totalNamedGaps} named gap(s))`,
    `  commands    : ${s.commands.specified}/${s.commands.total} specified (${s.commands.coveragePct}%) | unspecified=${s.commands.unspecified}, unusedProduces=${s.commands.unusedProduces}`,
    `  events      : ${s.events.emitted}/${s.events.total} emitted (${s.events.coveragePct}%) | folded=${s.events.folded}, subscribed=${s.events.subscribed}, orphan=${s.events.orphan}`,
    `  stateFields : ${s.stateFields.active + s.stateFields.waived}/${s.stateFields.total} active/waived (${s.stateFields.coveragePct}%) | dead=${s.stateFields.dead}, writeOnly=${s.stateFields.writeOnly}, unwritten=${s.stateFields.unwritten}, waived=${s.stateFields.waived}`,
    ...(s.nestedStateFields?.total > 0
      ? [`  nestedState : ${s.nestedStateFields.active + s.nestedStateFields.waived}/${s.nestedStateFields.total} active/waived (${s.nestedStateFields.coveragePct}%) | dead=${s.nestedStateFields.dead}, writeOnly=${s.nestedStateFields.writeOnly}, unwritten=${s.nestedStateFields.unwritten}, waived=${s.nestedStateFields.waived}`]
      : []),
    `  stories     : ${s.stories.specified}/${s.stories.total - s.stories.deferred} specified (${s.stories.coveragePct}%) | narrativeOnly=${s.stories.narrativeOnly}, unplaced=${s.stories.unplaced}, waived=${s.stories.waived}, deferred=${s.stories.deferred}`,
    `  readModels  : ${s.readModels.withHttpRoute}/${s.readModels.total} with HTTP route (${s.readModels.coveragePct}%) | noHttpRoute=${s.readModels.withoutHttpRoute}, materialized=${s.readModels.materialized}`,
    `  waivers     : ${s.waivers.total} total (high=${s.waivers.highRisk}, medium=${s.waivers.mediumRisk}, low=${s.waivers.lowRisk})`,
    `  openDebt    : ${s.openDebt.total} total (openHotspots=${s.openDebt.openHotspots}, unverifiedExterns=${s.openDebt.unverifiedExterns}, undeclaredAuthz=${s.openDebt.undeclaredAuthzOperations})`,
    ...(s.inputAndDispatchLineage?.total > 0
      ? [`  inputFields : ${s.inputAndDispatchLineage.total} gap(s) (unusedCmdParams=${s.inputAndDispatchLineage.unusedCommandParameters}, unusedPortParams=${s.inputAndDispatchLineage.unusedPortParameters}, unusedExternOutputs=${s.inputAndDispatchLineage.unusedExternOutputs}, unboundDispatch=${s.inputAndDispatchLineage.unboundDispatchParams})`]
      : []),
  ];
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
