// Markdown, human & file output renderers extracted from back-translation.mjs (#19, OPT-C2).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

function pct(part, total) {
  if (total <= 0) return 100;
  return Number(((part / total) * 100).toFixed(2));
}

function renderBlindStoriesSection(stories) {
  if (stories.length === 0) return ['## 2. User Capabilities & Exposed Endpoints', '', '_No stories declared._', ''];
  const lines = ['## 2. User Capabilities & Exposed Endpoints', ''];
  for (const st of stories) {
    const tag = st.implemented ? 'IMPLEMENTED' : `NOT IMPLEMENTED (${st.status})`;
    lines.push(`### ${st.name} [${tag}]`);
    if (st.role) lines.push(`- **Actor**: ${st.role}`);
    if (st.goal) lines.push(`- **Goal**: ${st.goal}`);
    if (st.soThat) lines.push(`- **Outcome**: ${st.soThat}`);
    if (st.routes.length > 0) {
      lines.push(`- **HTTP Endpoints**: ${st.routes.map(r => `\`${r.method} ${r.path}\` (${r.authzMode})`).join(', ')}`);
    } else {
      lines.push('- **HTTP Endpoints**: none (internal/event-driven or unexposed)');
    }
    lines.push('');
  }
  return lines;
}

function renderBlindDomainSection(domainCapabilities) {
  if (domainCapabilities.length === 0) return ['## 3. Executable Business Rules & State Changes', '', '_No domain aggregates declared._', ''];
  const lines = ['## 3. Executable Business Rules & State Changes', ''];
  for (const agg of domainCapabilities) {
    lines.push(`### ${agg.aggregate}`);
    const sfSummary = agg.stateFields.map(f => `${f.name}:${f.type}`).join(', ') || 'none';
    lines.push(`- **Tracked State**: ${sfSummary}`);
    if (agg.invariants.length > 0) lines.push(`- **Invariants**: ${agg.invariants.join(', ')}`);
    lines.push('');
    for (const cmd of agg.commands) {
      if (!cmd.implemented) {
        lines.push(`- **${cmd.command}**: *NOT IMPLEMENTED (0 executable rules)*`);
        continue;
      }
      const rejects = cmd.rejectCodes.length > 0 ? `rejects=[${cmd.rejectCodes.join(', ')}]` : 'rejects=none';
      const emits = cmd.emittedEvents.length > 0 ? `emits=[${cmd.emittedEvents.join(', ')}]` : 'emits=none';
      const updates = cmd.postUpdatedFields.length > 0 ? `updates=[${cmd.postUpdatedFields.join(', ')}]` : 'updates=none';
      lines.push(`- **${cmd.command}** (${cmd.ruleCount} rules): ${emits}; ${updates}; ${rejects}`);
    }
    lines.push('');
  }
  return lines;
}

function renderBlindReadModelsSection(readModels) {
  const lines = ['## 4. Query Views & Data Visibility', ''];
  if (readModels.length === 0) return [...lines, '_No read models declared._', ''];
  lines.push('| View | Visible To | Row Scope | Fields | Reachable HTTP Routes |');
  lines.push('| :--- | :--- | :--- | :--- | :--- |');
  for (const rm of readModels) {
    const fields = rm.fields.map(f => f.name).join(', ') || '—';
    const routes = rm.httpRoutes.map(r => `\`${r}\``).join(', ') || '*(none)*';
    lines.push(`| \`${rm.name}\` | ${rm.visibleTo.join(', ') || '—'} | ${rm.rowScope || '—'} | ${fields} | ${routes} |`);
  }
  lines.push('');
  return lines;
}

function renderBlindAutomationsAndExternsSection(automations, externs, compliance, exclusions) {
  const lines = ['## 5. Automations, External Dependencies & Exclusions', ''];
  if (automations.policies.length > 0) {
    lines.push('**Event-Triggered Automations**:');
    for (const p of automations.policies) {
      lines.push(`- \`${p.name}\`: reacts to [${p.triggerEvents.join(', ')}] → dispatches [${p.dispatchedCommands.join(', ') || 'none'}]`);
    }
    lines.push('');
  }
  if (automations.pipelines.length > 0) {
    lines.push('**Batch / Multi-Step Pipelines**:');
    for (const pl of automations.pipelines) {
      lines.push(`- \`${pl.name}\`: ${pl.steps.map(s => s.command || s.id).join(' → ')}`);
    }
    lines.push('');
  }
  if (externs.length > 0) {
    lines.push('**External System Dependencies**:');
    for (const e of externs) {
      lines.push(`- \`${e.name}\` (${e.transport}, verification=${e.verificationTier})`);
    }
    lines.push('');
  }
  if (compliance) {
    lines.push(`**Compliance**: industry=${compliance.industry || '—'}, jurisdictions=[${compliance.jurisdictions.join(', ') || '—'}], erasureRequired=${compliance.erasureRequired}, piiStrategy=${compliance.piiStrategy || '—'}`, '');
  }
  lines.push(
    '**Explicitly Unimplemented / Unexposed / Open Items (DO NOT assume these work)**:',
    `- Unimplemented commands (${exclusions.unimplementedCommands.length}): ${exclusions.unimplementedCommands.join(', ') || 'none'}`,
    `- Unimplemented stories (${exclusions.unimplementedStories.length}): ${exclusions.unimplementedStories.join(', ') || 'none'}`,
    `- Views without HTTP routes (${exclusions.unexposedReadModels.length}): ${exclusions.unexposedReadModels.join(', ') || 'none'}`,
    `- Open unresolved hotspots (${exclusions.openHotspots.length}): ${exclusions.openHotspots.map(h => h.id).join(', ') || 'none'}`,
    '',
  );
  return lines;
}

export function renderBlindBackTranslationMarkdownV2(packet) {
  const sha = packet.meta.canonicalSha256 ? packet.meta.canonicalSha256.slice(0, 12) : 'n/a';
  const roleLines = packet.roles.length > 0
    ? packet.roles.map(r => `- **${r.name}** (\`${r.kind}\`)${r.description ? `: ${r.description}` : ''}`)
    : ['_No explicit roles declared._'];
  const journeyLines = packet.journeys.length > 0
    ? packet.journeys.flatMap(j => [
      `### ${j.name}`,
      ...(j.goal ? [`- **Goal**: ${j.goal}`] : []),
      ...j.stages.map(st => `- **${st.name}**: ${st.stories.join(', ') || '—'}`),
      '',
    ])
    : ['_No user journeys declared._', ''];

  return [
    `# Blind Reverse-PRD Draft (${packet.meta.system}/${packet.meta.context})`,
    '',
    `> **BLIND BACK-TRANSLATION INPUT ONLY** — Derived strictly from compiled \`canonical-v2.json\` (\`sha=${sha}\`) with all original PRD references, requirement IDs, and legacy anchors stripped (\`leakCheck.passed=${packet.leakCheck.passed}\`).`,
    '> Hand ONLY this file to an isolated blind reviewer to reconstruct a plain-language PRD before diffing against the original PRD.',
    '',
    '## 1. System Actors & Journeys',
    '',
    ...roleLines,
    '',
    ...journeyLines,
    ...renderBlindStoriesSection(packet.stories),
    ...renderBlindDomainSection(packet.domainCapabilities),
    ...renderBlindReadModelsSection(packet.readModels),
    ...renderBlindAutomationsAndExternsSection(
      packet.automations,
      packet.externalDependencies,
      packet.compliance,
      packet.exclusionsAndOpenItems,
    ),
  ].join('\n');
}

function escapeMdCell(text) {
  return String(text ?? '').replace(/\|/gu, '\\|');
}

export function renderBackTranslationDeltaMarkdownV2(delta) {
  const s = delta.summary;
  const lines = [
    '# Layer 2 Blind Back-Translation Delta Audit Worksheet',
    '',
    `> Read-only semantic coverage diff (Original PRD: \`${delta.prdFile || 'inline'}\` vs. Blind PRD: \`${delta.blindFile || 'generated-draft'}\`).`,
    '',
    '## 1. Clause Coverage Summary',
    '',
    '| Metric | Count | Ratio |',
    '| :--- | :---: | :---: |',
    `| Total Substantive PRD Clauses | ${s.totalClauses} | 100% |`,
    `| Likely Covered (overlap ≥ 45%) | ${s.likelyCovered} | ${s.coveragePct}% |`,
    `| Needs Review / Potential Drift (20%–44%) | ${s.needsReview} | ${pct(s.needsReview, s.totalClauses)}% |`,
    `| Candidate Missing (< 20%) | ${s.candidateMissing} | ${pct(s.candidateMissing, s.totalClauses)}% |`,
    '',
    `## 2. Candidate Missing Requirements (${s.candidateMissing})`,
    '',
  ];
  if (delta.candidateMissingClauses.length === 0) {
    lines.push('_No candidate missing clauses detected._', '');
  } else {
    lines.push('| ID | Line | Section | Overlap | Original PRD Clause | Disposition |');
    lines.push('| :--- | :---: | :--- | :---: | :--- | :--- |');
    for (const c of delta.candidateMissingClauses) {
      lines.push(`| \`${c.id}\` | L${c.line} | ${escapeMdCell(c.section)} | ${Math.round(c.overlapRatio * 100)}% | ${escapeMdCell(c.text)} | [ ] MISSING / DISTORTED / DEFERRED / OUT-OF-SCOPE / COVERED |`);
    }
    lines.push('');
  }
  lines.push(`## 3. Needs-Review / Potential Semantic Drift (${s.needsReview})`, '');
  if (delta.needsReviewClauses.length === 0) {
    lines.push('_No partial-overlap drift candidates detected._', '');
  } else {
    lines.push('| ID | Line | Overlap | Original PRD Clause | Closest Blind PRD Excerpt | Disposition |');
    lines.push('| :--- | :---: | :---: | :--- | :--- | :--- |');
    for (const c of delta.needsReviewClauses) {
      lines.push(`| \`${c.id}\` | L${c.line} | ${Math.round(c.overlapRatio * 100)}% | ${escapeMdCell(c.text)} | ${escapeMdCell(c.bestMatchExcerpt || '—')} | [ ] OK / DISTORTED / MISSING |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function renderBackTranslationHumanV2(result) {
  if (result.schemaVersion === 'co-arising.back-translation-delta/v1') {
    const s = result.summary;
    const lines = [
      `[BACK-TRANSLATION DELTA] ${s.likelyCovered}/${s.totalClauses} likely covered (${s.coveragePct}%) | needsReview=${s.needsReview}, candidateMissing=${s.candidateMissing}`,
    ];
    for (const c of result.candidateMissingClauses.slice(0, 10)) {
      lines.push(`  - [candidate-missing] ${c.id} (L${c.line}, ${Math.round(c.overlapRatio * 100)}%): ${c.text.slice(0, 100)}`);
    }
    if (result.candidateMissingClauses.length > 10) {
      lines.push(`  ... and ${result.candidateMissingClauses.length - 10} more candidate missing clauses`);
    }
    return lines.join('\n');
  }
  const ex = result.exclusionsAndOpenItems;
  return [
    `[BACK-TRANSLATION BLIND PACKET] ${result.meta.system}/${result.meta.context} (leakCheck=${result.leakCheck.passed ? 'PASS' : 'FAIL'})`,
    `  stories      : ${result.stories.filter(s => s.implemented).length}/${result.stories.length} implemented`,
    `  aggregates   : ${result.domainCapabilities.length} (${ex.unimplementedCommands.length} unimplemented command(s))`,
    `  readModels   : ${result.readModels.length} (${ex.unexposedReadModels.length} without HTTP route)`,
    `  externs      : ${result.externalDependencies.length} | openHotspots=${ex.openHotspots.length}`,
  ].join('\n');
}

export function writeBackTranslationFiles(result, { outJson = null, outMd = null } = {}) {
  const written = {};
  if (outJson) {
    const absJson = resolve(outJson);
    mkdirSync(dirname(absJson), { recursive: true });
    writeFileSync(absJson, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    written.outJson = absJson;
  }
  if (outMd) {
    const absMd = resolve(outMd);
    mkdirSync(dirname(absMd), { recursive: true });
    const md = result.schemaVersion === 'co-arising.back-translation-delta/v1'
      ? renderBackTranslationDeltaMarkdownV2(result)
      : renderBlindBackTranslationMarkdownV2(result);
    writeFileSync(absMd, md, 'utf8');
    written.outMd = absMd;
  }
  return written;
}
