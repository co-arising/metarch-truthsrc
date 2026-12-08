// Rendering helpers extracted from event-matrix.mjs (#19, OPT-C2).

function yamlScalar(str) {
  const text = String(str ?? '');
  if (!text) return '""';
  if (/[:#[\]{},&*!|>'"%@`\n]/u.test(text) || /^\s|\s$/u.test(text)) {
    return JSON.stringify(text);
  }
  return text;
}

function renderTimelineYamlLines(tl) {
  const lines = [
    `    - id: ${yamlScalar(tl.id)}`,
    `      name: ${yamlScalar(tl.name)}`,
    '      events:',
  ];
  for (const ev of tl.events ?? []) {
    const ref = ev.aggregate ? `${ev.aggregate}.${ev.event}` : ev.event;
    lines.push(`        - event: ${yamlScalar(ref)}`);
    lines.push(`          sequence: ${ev.sequence}`);
    lines.push(`          step: ${ev.step}`);
    if (ev.pivotal) lines.push('          pivotal: true');
    if (ev.description) lines.push(`          description: ${yamlScalar(ev.description)}`);
  }
  return lines;
}

function renderHotspotYamlLines(hs) {
  const lines = [
    `    - id: ${yamlScalar(hs.id)}`,
    `      question: ${yamlScalar(hs.question)}`,
  ];
  if ((hs.linkedEvents ?? []).length > 0) {
    lines.push(`      linkedEvents: [${hs.linkedEvents.map(yamlScalar).join(', ')}]`);
  }
  lines.push(`      status: ${yamlScalar(hs.status)}`);
  if (hs.blocking) lines.push('      blocking: true');
  if (hs.resolution) lines.push(`      resolution: ${yamlScalar(hs.resolution)}`);
  return lines;
}

export function renderEventFlowYamlSnippet(matrix) {
  const lines = [
    '# Generated from EventStorming Event Matrix — paste into truth/structures/*.yaml',
    'eventFlow:',
    '  timelines:',
  ];
  for (const tl of matrix.timelines ?? []) {
    lines.push(...renderTimelineYamlLines(tl));
  }
  if ((matrix.hotspots ?? []).length > 0) {
    lines.push('  hotspots:');
    for (const hs of matrix.hotspots) {
      lines.push(...renderHotspotYamlLines(hs));
    }
  }
  return `${lines.join('\n')}\n`;
}

export function renderEventMatrixMermaid(matrix) {
  const lines = ['flowchart LR'];
  const sanitize = s => String(s ?? 'n').replace(/[^A-Za-z0-9_]/gu, '_');
  const prevPivotalIds = [];

  (matrix.timelines ?? []).forEach((tl, tlIdx) => {
    const sgId = `TL_${tlIdx}_${sanitize(tl.id)}`;
    lines.push(`  subgraph ${sgId}["${String(tl.name).replace(/"/gu, '\'')}"]`);
    let prevId = null;
    for (const ev of tl.events ?? []) {
      const nodeId = `EV_${tlIdx}_${ev.sequence}_${ev.step}_${sanitize(ev.event)}`;
      const badge = ev.pivotal ? '★ ' : '';
      const aggPrefix = ev.aggregate ? `${ev.aggregate}.` : '';
      const label = `${badge}${aggPrefix}${ev.event} (s${ev.sequence}:${ev.step})`.replace(/"/gu, '\'');
      if (ev.pivotal) {
        lines.push(`    ${nodeId}(("${label}"))`);
      } else {
        lines.push(`    ${nodeId}["${label}"]`);
      }
      if (prevId) lines.push(`    ${prevId} --> ${nodeId}`);
      prevId = nodeId;
    }
    lines.push('  end');
    if (prevId) prevPivotalIds.push({ first: tl.events[0] ? `EV_${tlIdx}_${tl.events[0].sequence}_${tl.events[0].step}_${sanitize(tl.events[0].event)}` : null, last: prevId });
  });

  for (let i = 1; i < prevPivotalIds.length; i += 1) {
    if (prevPivotalIds[i - 1].last && prevPivotalIds[i].first) {
      lines.push(`  ${prevPivotalIds[i - 1].last} -.-> ${prevPivotalIds[i].first}`);
    }
  }

  for (const hs of matrix.hotspots ?? []) {
    const hsId = `HS_${sanitize(hs.id)}`;
    const icon = hs.status === 'resolved' ? '✓' : '⚠';
    lines.push(`  ${hsId}{{"${icon} ${String(hs.question).slice(0, 36).replace(/"/gu, '\'')}"}}`);
    for (const evRef of hs.linkedEvents ?? []) {
      const evShort = evRef.includes('.') ? evRef.split('.').pop() : evRef;
      const match = (matrix.cells ?? []).find(c => c.event === evShort || `${c.aggregate}.${c.event}` === evRef);
      if (match) {
        const tlIdx = (matrix.timelines ?? []).findIndex(t => t.name === match.timeline);
        if (tlIdx >= 0) {
          const targetId = `EV_${tlIdx}_${match.sequence}_${match.step}_${sanitize(match.event)}`;
          lines.push(`  ${hsId} -.-> ${targetId}`);
        }
      }
    }
  }

  return lines.join('\n');
}

function formatEventMatrixCell(cell) {
  const parts = [`${cell.pivotal ? '★ ' : ''}**${cell.event}**`];
  if (cell.producerCommands.length > 0) parts.push(`← ${cell.producerCommands.join(', ')}`);
  if (cell.consumerReadModels.length > 0) parts.push(`→ RM:${cell.consumerReadModels.join(', ')}`);
  if (cell.consumerPolicies.length > 0) parts.push(`⚡ ${cell.consumerPolicies.join(', ')}`);
  return parts.join('<br/>');
}

function renderEventMatrixGridSection(timelines, spaceLanes) {
  if (timelines.length === 0 || spaceLanes.length === 0) return [];
  const header = ['Space / Aggregate', ...timelines.map((tl, idx) => `${idx + 1}. ${tl.name}`)];
  const lines = [
    '## 1. 2D Event Matrix (Space/Aggregate × Timeline, Ordered by First Event)',
    '',
    `| ${header.join(' | ')} |`,
    `| :--- | ${timelines.map(() => ':---').join(' | ')} |`,
  ];
  for (const lane of spaceLanes) {
    const row = [`**${lane.name}**`];
    for (const tl of timelines) {
      const matches = lane.events.filter(c => c.timeline === tl.name);
      row.push(matches.length === 0 ? '—' : matches.map(formatEventMatrixCell).join(' → '));
    }
    lines.push(`| ${row.join(' | ')} |`);
  }
  lines.push('');
  return lines;
}

function renderEventMatrixHotspotsSection(hotspots) {
  if (hotspots.length === 0) return [];
  const lines = [
    '## 3. EventStorming Hotspots (Questions & Arbitrations)',
    '',
    '| ID | Status | Blocking | Question | Linked Events | Resolution |',
    '| :--- | :---: | :---: | :--- | :--- | :--- |',
  ];
  for (const hs of hotspots) {
    lines.push(`| \`${hs.id}\` | \`${hs.status}\` | ${hs.blocking ? 'YES' : 'no'} | ${hs.question} | ${(hs.linkedEvents ?? []).join(', ') || '—'} | ${hs.resolution || '—'} |`);
  }
  lines.push('');
  return lines;
}

export function renderEventMatrixMarkdown(matrix) {
  const s = matrix.stats ?? {};
  const recoveredSuffix = s.recoveredFromAggregates
    ? ` · Recovered from \`aggregates/*/notes/\`: **${s.recoveredFromAggregates}**`
    : '';
  const timelines = matrix.timelines ?? [];
  const lines = [
    `# EventStorming 2D Event Matrix (${matrix.system} / ${matrix.subdomain})`,
    '',
    `> Source: \`${matrix.sourceKind}\` · Timelines: **${s.timelineCount ?? 0}** · Events: **${s.eventCount ?? 0}** · Pivotal Milestones: **${s.pivotalCount ?? 0}** · Hotspots: **${s.hotspotCount ?? 0}** (Open: ${s.openHotspotCount ?? 0})${recoveredSuffix}`,
    '',
    ...renderEventMatrixGridSection(timelines, matrix.spaceLanes ?? []),
  ];

  if (timelines.length > 0) {
    lines.push('## 2. Timeline Backbone (Mermaid)', '');
    lines.push('```mermaid', renderEventMatrixMermaid(matrix), '```', '');
  }

  lines.push(...renderEventMatrixHotspotsSection(matrix.hotspots ?? []));
  return lines.join('\n');
}
