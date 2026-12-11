// Demo acceptance evaluator, Markdown/human renderers & file writers extracted from feature-map.mjs (#19, OPT-C2).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { toSlug } from '../../codegen/onion-routes.mjs';
import { renderFeatureMapHtmlV2 } from './html.mjs';

export { renderFeatureMapHtmlV2 };

function uniqueOrdered(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function buildScreenSpec(matrix, idx) {
  const screens = [];
  for (const row of matrix) {
    for (const cell of row.cells) {
      if (cell.empty) continue;
      const viewNames = uniqueOrdered(cell.stories.flatMap(s => [
        ...s.readsViews.map(v => v.name),
        ...s.views.map(v => v.name),
        ...s.updatedReadModels.map(v => v.name),
      ]));
      const readModels = viewNames.map(name => {
        const rm = idx.rmByName.get(name);
        return {
          name,
          httpRoutes: idx.rmRoutesByName.get(name) ?? [],
          rationale: rm?.rationale ?? null,
          fields: (rm?.fields ?? []).map(f => ({
            name: f.name,
            type: f.type,
            sensitivity: f.sensitivity ?? 'none',
          })),
        };
      });
      const actions = cell.stories.flatMap(s => s.httpRoutes.map(r => ({
        story: s.name,
        method: r.method,
        path: r.path,
        operation: r.operation,
        formFields: r.formFields,
        forbiddenUntrustedFields: r.forbiddenUntrustedFields,
        rejectCodes: s.rejectCodes,
        refreshesViews: s.updatedReadModels.map(u => u.name),
      })));
      screens.push({
        screenId: `${toSlug(cell.role)}-${toSlug(cell.stageId)}`,
        role: cell.role,
        stageId: cell.stageId,
        stageName: cell.stageName,
        timeline: cell.timeline,
        stories: cell.stories.map(s => s.name),
        readModels,
        actions,
      });
    }
  }
  return screens;
}

function sanitizeMermaidId(raw) {
  return String(raw).replace(/[^A-Za-z0-9_]/gu, '_');
}

function makeBlankEvaluation(planStep, status, note) {
  return {
    ...planStep,
    status,
    writtenPayload: null,
    writeStatus: null,
    readBackStatus: null,
    readBackSnapshot: null,
    expected: null,
    actual: null,
    note,
  };
}

export function buildDemoAcceptanceReportV2(featureMap, stepResults = []) {
  const resultsByStep = new Map(stepResults.map(r => [r.stepNo, r]));
  const evaluated = [];
  let stoppedAtStep = null;

  for (const planStep of featureMap.demoPlan) {
    if (stoppedAtStep !== null) {
      evaluated.push(makeBlankEvaluation(planStep, 'SKIPPED_AFTER_FAILURE', `Stopped after step ${stoppedAtStep} failed`));
      continue;
    }
    if (!planStep.runnable) {
      evaluated.push(makeBlankEvaluation(planStep, 'BLOCKED', planStep.blockReason));
      continue;
    }
    const res = resultsByStep.get(planStep.stepNo);
    if (!res) {
      evaluated.push(makeBlankEvaluation(planStep, 'PENDING', 'Not executed yet'));
      continue;
    }
    const passed = Boolean(res.passed);
    if (!passed) stoppedAtStep = planStep.stepNo;
    evaluated.push({
      ...planStep,
      status: passed ? 'PASS' : 'FAIL',
      writtenPayload: res.writtenPayload ?? null,
      writeStatus: res.writeStatus ?? null,
      readBackStatus: res.readBackStatus ?? null,
      readBackSnapshot: res.readBackSnapshot ?? null,
      expected: res.expected ?? null,
      actual: res.actual ?? null,
      note: res.note ?? null,
    });
  }

  const passedCount = evaluated.filter(e => e.status === 'PASS').length;
  const failedCount = evaluated.filter(e => e.status === 'FAIL').length;
  const blockedCount = evaluated.filter(e => e.status === 'BLOCKED').length;
  const pendingCount = evaluated.filter(e => e.status === 'PENDING').length;
  const skippedCount = evaluated.filter(e => e.status === 'SKIPPED_AFTER_FAILURE').length;

  return {
    schemaVersion: 'co-arising.demo-acceptance/v1',
    system: featureMap.system,
    context: featureMap.context,
    canonicalSha256: featureMap.canonicalSha256,
    overallPassed: failedCount === 0 && pendingCount === 0 && passedCount > 0,
    stoppedAtStep,
    counts: {
      total: evaluated.length,
      passed: passedCount,
      failed: failedCount,
      blocked: blockedCount,
      pending: pendingCount,
      skippedAfterFailure: skippedCount,
    },
    steps: evaluated,
  };
}

function formatMarkdownCellStories(cell, stageStepCount) {
  if (cell.empty) return '—';
  return cell.stories.map(s => (stageStepCount > 1 && s.stepLabel ? `${s.stepLabel} \`${s.name}\`` : `\`${s.name}\``)).join('<br>');
}

function renderMatrixTableMarkdown(featureMap) {
  const stageHeaders = featureMap.stages.map(s => (s.timeline ? `${s.name} (\`${s.timeline}\`)` : s.name));
  const rows = [
    `| Role \\ Stage | ${stageHeaders.join(' | ')} |`,
    `| :--- | ${featureMap.stages.map(() => ':---').join(' | ')} |`,
  ];
  for (const row of featureMap.matrix) {
    const cells = row.cells.map((c, stageIdx) => {
      const stepCount = featureMap.stages[stageIdx]?.orderedStories?.length ?? c.stories.length;
      return formatMarkdownCellStories(c, stepCount);
    });
    rows.push(`| **${row.role}** | ${cells.join(' | ')} |`);
  }
  return rows;
}

function orDash(v) {
  return v || '—';
}

function joinOrDash(list) {
  return list && list.length > 0 ? list.join(', ') : '—';
}

function escapeMermaidLabel(text) {
  return String(text).replaceAll('"', "'");
}

function renderWiringMermaid(edges) {
  if (edges.length === 0) return ['_No cross-story wiring edges detected yet._', ''];
  const lines = ['```mermaid', 'flowchart LR'];
  for (const e of edges) {
    const fromId = sanitizeMermaidId(e.fromStory);
    const toId = sanitizeMermaidId(e.toStory);
    if (e.kind === 'automated-policy') {
      const policy = e.lineage?.policyChain?.policy;
      const policySuffix = policy && policy !== e.toStory ? ` via ${policy}` : '';
      const label = escapeMermaidLabel(`system | event: ${e.viaEvent}${policySuffix}`);
      lines.push(`  ${fromId}["${e.fromStory}"] -->|"${label}"| ${toId}["${e.toStory}"]`);
    } else if (e.kind === 'notification') {
      const targetViews = joinOrDash(e.lineage?.notification?.reloadsViews);
      const label = escapeMermaidLabel(`notify (${e.channel}) | event: ${e.viaEvent} -> ${targetViews}`);
      lines.push(`  ${fromId}["${e.fromStory}"] ==>|"${label}"| ${toId}["${e.toStory}"]`);
    } else {
      const qSuffix = e.queueChange ? ` | ${e.queueChange.summary}` : '';
      const label = escapeMermaidLabel(`human | reads: ${e.viaReadModel}${qSuffix}`);
      lines.push(`  ${fromId}["${e.fromStory}"] -.->|"${label}"| ${toId}["${e.toStory}"]`);
    }
  }
  lines.push('```', '');
  return lines;
}

function formatPolicyLineageCell(e) {
  const pc = e.lineage.policyChain;
  return `event \`${orDash(e.viaEvent)}\` -> policy \`${pc.policy}\` -> cmd \`${joinOrDash(pc.targetCommands)}\` -> event \`${joinOrDash(pc.resultingEvents)}\``;
}

function formatNotificationLineageCell(e) {
  const n = e.lineage.notification;
  const mode = n.refreshMode ? ` (${n.refreshMode})` : '';
  return `event \`${orDash(e.viaEvent)}\` -> channel \`${orDash(e.channel)}\` -> actor \`${orDash(e.actor)}\` -> reloads \`${joinOrDash(n.reloadsViews)}\`${mode}`;
}

function formatHumanLineageCell(e) {
  const fields = joinOrDash(e.lineage.updatedFields.map(f => f.field));
  const queueText = e.queueChange ? e.queueChange.summary : `\`${orDash(e.viaReadModel)}\``;
  const dec = e.decision || '_(unconfirmed)_';
  return `event \`${joinOrDash(e.viaEvents)}\` -> \`${orDash(e.viaReadModel)}\` [${fields}] -> ${queueText} -> actor \`${orDash(e.actor)}\` -> ${dec}`;
}

function formatEdgeLineageCell(e) {
  if (e.kind === 'automated-policy') return formatPolicyLineageCell(e);
  if (e.kind === 'notification') return formatNotificationLineageCell(e);
  return formatHumanLineageCell(e);
}

function renderRelayDetailsMarkdown(edges, filteredEdges, diagnostics) {
  const lines = [];
  if (edges.length > 0) {
    lines.push('### 3b. Relay Edge Lineage Details', '');
    lines.push('| Type | From | To | Confirmed | Lineage Chain |');
    lines.push('| :--- | :--- | :--- | :---: | :--- |');
    for (const e of edges) {
      const conf = e.confirmed ? 'yes' : 'no';
      lines.push(`| ${e.relayType} | \`${e.fromStory}\` | \`${e.toStory}\` | ${conf} | ${formatEdgeLineageCell(e)} |`);
    }
    lines.push('');
  }
  const hasDiag = diagnostics.length > 0 || filteredEdges.length > 0;
  if (hasDiag) {
    lines.push('### 3c. Relay & Lineage Diagnostics', '');
    for (const d of diagnostics) {
      lines.push(`- **[${d.severity}] \`${d.code}\`** (${d.target}): ${d.message}`);
    }
    for (const f of filteredEdges) {
      lines.push(`- **[filtered]** \`${f.fromStory}\` -> \`${f.toStory}\` via \`${f.viaReadModel}\` (${f.reason})`);
    }
    lines.push('');
  }
  return lines;
}

function renderStorySliceLines(slice) {
  const routes = slice.httpRoutes.map(r => `\`${r.method} ${r.path}\``).join(', ') || `(${slice.triggerKind})`;
  const reads = slice.readsViews.map(v => `\`${v.name}\``).join(', ') || '—';
  const cmds = slice.dispatchedCommands.map(c => `\`${c}\``).join(', ') || '—';
  const evs = slice.emittedEvents.map(e => `\`${e}\``).join(', ') || '—';
  const updated = slice.updatedReadModels
    .map(rm => `\`${rm.name}\`${rm.httpRoutes.length > 0 ? ` (${rm.httpRoutes[0]})` : ' (no-http-route)'}`)
    .join(', ') || '—';
  return `| \`${slice.name}\` | ${slice.role} | ${reads} | ${routes} | ${cmds} | ${evs} | ${updated} |`;
}

export function renderFeatureMapMarkdownV2(featureMap) {
  const s = featureMap.summary;
  const lines = [
    `# Feature Map & Executable Demo Plan (${featureMap.system}/${featureMap.context})`,
    '',
    `> Schema: \`${featureMap.schemaVersion}\` | Canonical SHA-256: \`${featureMap.canonicalSha256 ?? 'n/a'}\``,
    '',
    '## 1. Executive Summary',
    '',
    `- **Matrix**: ${s.roleCount} role(s) x ${s.stageCount} stage(s) = ${s.totalCells} cells (${s.populatedCells} populated, **${s.emptyCells} empty**)`,
    `- **Stories**: ${s.storyCount} | **Screens**: ${s.screenCount}`,
    `- **Cross-Story Wiring**: ${s.automatedEdges} automated policy edge(s), ${s.humanDecisionEdges} human-decision read-model edge(s), ${s.notificationEdges} notification edge(s) (policy status: ${s.automatedPolicyStatus})`,
    `- **Write-Then-Read Demo Plan**: ${s.runnableDemoSteps}/${s.demoStepCount} runnable (${s.blockedDemoSteps} blocked)`,
    '',
    '## 2. Role x Stage Feature Map',
    '',
    '> Empty cells (`—`) are preserved intentionally as structural coverage diagnostics.',
    '',
    ...renderMatrixTableMarkdown(featureMap),
    '',
    '## 3. Cross-Story Wiring',
    '',
    ...renderWiringMermaid(featureMap.edges),
    ...renderRelayDetailsMarkdown(featureMap.edges, featureMap.filteredEdges, featureMap.diagnostics),
    '## 4. Event Slice Wiring by Stage',
    '',
    '| Story | Role | Reads Views | Trigger / Route | Commands | Emitted Events | Updated ReadModels |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const row of featureMap.matrix) {
    for (const cell of row.cells) {
      for (const slice of cell.stories) lines.push(renderStorySliceLines(slice));
    }
  }
  lines.push('', '## 5. Write-Then-Read Demo Plan', '');
  if (featureMap.demoPlan.length === 0) {
    lines.push('_No write stories available to build a write-then-read demo sequence._', '');
  } else {
    lines.push('| # | Stage | Role | Story | Write Route | Read-Back Model & Route | Status |');
    lines.push('| :---: | :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const st of featureMap.demoPlan) {
      const rb = st.readBackModel
        ? `\`${st.readBackModel}\` (${st.readBackRoute ?? 'no-http-route'})`
        : '—';
      const status = st.runnable ? 'RUNNABLE' : `BLOCKED (${st.blockReason})`;
      lines.push(`| ${st.stepNo} | ${st.stageName} | ${st.role} | \`${st.story}\` | ${st.writeRoute ? `\`${st.writeRoute}\`` : '—'} | ${rb} | ${status} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function renderFeatureMapHumanV2(featureMap) {
  const s = featureMap.summary;
  const lines = [
    `[feature-map-v2] ${featureMap.system}/${featureMap.context}`,
    `  Matrix: ${s.roleCount} roles x ${s.stageCount} stages (${s.populatedCells}/${s.totalCells} populated, ${s.emptyCells} empty)`,
    `  Stories: ${s.storyCount} | Screens: ${s.screenCount} | Edges: ${s.automatedEdges} automated, ${s.humanDecisionEdges} human-decision, ${s.notificationEdges} notification (policy: ${s.automatedPolicyStatus}, diagnostics: ${s.diagnosticCount})`,
    `  Demo Plan: ${s.runnableDemoSteps}/${s.demoStepCount} runnable (${s.blockedDemoSteps} blocked)`,
  ];
  for (const st of featureMap.demoPlan) {
    const tag = st.runnable ? 'RUNNABLE' : `BLOCKED:${st.blockReason}`;
    lines.push(`  [${st.stepNo}] (${tag}) ${st.role}@${st.stageName} ${st.story}: ${st.writeRoute ?? 'no-write-route'} -> ${st.readBackModel ?? 'no-readmodel'} (${st.readBackRoute ?? 'no-read-route'})`);
  }
  return lines.join('\n');
}

export function renderDemoAcceptanceMarkdownV2(report) {
  const c = report.counts;
  const verdict = report.overallPassed ? 'PASS' : 'FAIL';
  const lines = [
    `# Demo Acceptance Evidence (${report.system}/${report.context})`,
    '',
    `> Verdict: **${verdict}** | Passed: ${c.passed}/${c.total} | Failed: ${c.failed} | Blocked: ${c.blocked} | Pending: ${c.pending} | Skipped: ${c.skippedAfterFailure}`,
    '',
  ];
  if (report.stoppedAtStep !== null) {
    lines.push(`> **Stopped at Step ${report.stoppedAtStep}**: execution halted at first failing write-then-read verification step.`, '');
  }
  lines.push('| # | Story | Write Route | Write Status | Read-Back Route | Read-Back Status | Verdict | Note |');
  lines.push('| :---: | :--- | :--- | :---: | :--- | :---: | :---: | :--- |');
  for (const st of report.steps) {
    lines.push(`| ${st.stepNo} | \`${st.story}\` | ${st.writeRoute ?? '—'} | ${st.writeStatus ?? '—'} | ${st.readBackRoute ?? '—'} | ${st.readBackStatus ?? '—'} | **${st.status}** | ${st.note ?? '—'} |`);
  }
  lines.push('');
  return lines.join('\n');
}

export function writeFeatureMapFiles(featureMap, { outJson, outMd, outHtml, outScreenSpec } = {}) {
  const written = {};
  if (outJson) {
    const abs = resolve(outJson);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `${JSON.stringify(featureMap, null, 2)}\n`, 'utf8');
    written.outJson = abs;
  }
  if (outMd) {
    const abs = resolve(outMd);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, renderFeatureMapMarkdownV2(featureMap), 'utf8');
    written.outMd = abs;
  }
  if (outHtml) {
    const abs = resolve(outHtml);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, renderFeatureMapHtmlV2(featureMap), 'utf8');
    written.outHtml = abs;
  }
  if (outScreenSpec) {
    const abs = resolve(outScreenSpec);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `${JSON.stringify({
      schemaVersion: 'co-arising.screen-spec/v1',
      system: featureMap.system,
      context: featureMap.context,
      screens: featureMap.screenSpec,
    }, null, 2)}\n`, 'utf8');
    written.outScreenSpec = abs;
  }
  return written;
}
