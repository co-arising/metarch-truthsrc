// Sandwich Context Pack exporter for co-arising 2.0 Channel 4B @cloze TDD slots.
// Queries SQLite knowledge dependency graph + Canonical Model v2 so coding agents never need repo-wide grep.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { queryV2KnowledgeNeighbors } from './knowledge-db.mjs';

function findClozeBounds(filePath, slotId) {
  if (!existsSync(filePath)) return null;
  const lines = readFileSync(filePath, 'utf8').split('\n');
  let startLine = null;
  let endLine = null;
  lines.forEach((line, idx) => {
    if (line.includes(`@cloze:start(${slotId})`)) startLine = idx + 1;
    if (line.includes(`@cloze:end(${slotId})`)) endLine = idx + 1;
  });
  if (startLine === null || endLine === null) return null;
  return { file: filePath, startLine, endLine, editableStart: startLine + 1, editableEnd: endLine - 1 };
}

function walkHandwrittenFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkHandwrittenFiles(full, out);
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.scala'))) out.push(full);
  }
  return out;
}

function locateClozeBoundsInWorkspace(workspaceDir, slotId) {
  if (!workspaceDir) return null;
  const absWs = resolve(workspaceDir);
  const directTs = join(absWs, `handwritten/${slotId}.cloze.ts`);
  const foundDirect = findClozeBounds(directTs, slotId);
  if (foundDirect) return foundDirect;
  for (const candidate of walkHandwrittenFiles(join(absWs, 'handwritten'))) {
    const found = findClozeBounds(candidate, slotId);
    if (found) return found;
  }
  return null;
}

function buildTopBread(canonicalV2, behavior, graphNeighbors) {
  const aggName = behavior.kind === 'slice' ? behavior.target.split('.')[0] : null;
  const aggregate = aggName
    ? canonicalV2.structures.aggregates.find(a => a.name === aggName) ?? null
    : null;
  const story = behavior.kind === 'story'
    ? canonicalV2.structures.stories.find(s => s.name === behavior.target) ?? null
    : null;

  const topBread = {
    exactTypes: canonicalV2.structures.exactTypes,
    valueObjects: canonicalV2.structures.valueObjects,
    aggregate,
    story,
    relatedGraphNodes: (graphNeighbors?.relatedNodes ?? []).map(n => ({ id: n.id, kind: n.kind, name: n.name })),
  };
  return { aggregate, story, topBread };
}

function buildMiddle(behavior, story, slotId, clozeBounds) {
  return {
    slotId,
    target: behavior.target,
    layer: behavior.layer,
    tier: behavior.theory.tier,
    logic: behavior.theory.logic,
    hitPolicy: behavior.hitPolicy,
    callerContract: story?.callerContract ?? null,
    externs: behavior.externs,
    axioms: behavior.axioms,
    rules: behavior.rules.map(r => ({
      id: r.id,
      firstHitOrder: r.firstHitOrder,
      command: r.command,
      actions: r.actions,
      postCount: r.post.length,
    })),
    clozeBounds,
  };
}

function buildBottomBread(behavior) {
  return {
    testIrSha256: behavior.testIr.sha256,
    lockedOracles: behavior.testIr.scenarios.flatMap(sc => (
      sc.examples.map(ex => ({
        specId: ex.ruleId,
        command: sc.command,
        outcome: ex.outcome,
        hasSecondaryWitness: Boolean(ex.secondaryWitness),
      }))
    )),
  };
}

function formatRuleRow(rule, scenarios) {
  const ex = scenarios.flatMap(s => s.examples).find(e => e.ruleId === rule.id);
  return `| ${rule.firstHitOrder} | \`${rule.id}\` | \`${rule.command ?? '*'}\` | ${ex?.outcome ?? ''} |`;
}

function formatStoryLine(story) {
  if (!story) return '';
  const dispatches = (story.dispatches ?? []).map(d => `\`${d}\``).join(', ') || '(none)';
  return `- Story \`${story.name}\` Dispatches: ${dispatches}`;
}

function renderSandwichMarkdown({ canonicalV2, behavior, aggregate, story, slotId, clozeBounds, bottomBread }) {
  const clozeLine = clozeBounds
    ? `- **Editable @cloze Slot**: \`${clozeBounds.file}\` lines \`${clozeBounds.editableStart}..${clozeBounds.editableEnd}\``
    : '- **Editable @cloze Slot**: (not yet materialized)';
  const exactTypesText = canonicalV2.structures.exactTypes.map(e => `\`${e.name}(scale=${e.scale})\``).join(', ') || '(none)';
  const valueObjectsText = canonicalV2.structures.valueObjects.map(v => `\`${v.name}\``).join(', ') || '(none)';
  const aggLine = aggregate
    ? `- Aggregate \`${aggregate.name}\` State Fields: ${aggregate.stateFields.map(f => `\`${f.name}: ${f.type}\``).join(', ')}`
    : '';
  const callerLines = story?.callerContract ? [`- **@caller Contract**: \`${JSON.stringify(story.callerContract)}\``] : [];
  const externLines = behavior.externs.length > 0
    ? [`- **Extern Predicates**: ${behavior.externs.map(e => `\`${e.name}(${e.params.join(', ')})\``).join(', ')}`]
    : [];

  return [
    `# Sandwich Context Pack — \`${slotId}\` (\`${behavior.target}\`)`,
    '',
    `- **Layer**: \`${behavior.layer}\` | **Tier**: \`${behavior.theory.tier}\` (${behavior.theory.logic}) | **HitPolicy**: \`${behavior.hitPolicy}\``,
    `- **Canonical SHA-256**: \`${canonicalV2.canonicalSha256.slice(0, 16)}\``,
    clozeLine,
    '',
    '## 1. Top Bread — Closed-Over Types & Signatures',
    '',
    `- Exact Types: ${exactTypesText}`,
    `- Value Objects: ${valueObjectsText}`,
    aggLine,
    formatStoryLine(story),
    '',
    '## 2. Middle — Authoritative EARS Contract & Caller Guarantees',
    '',
    ...callerLines,
    ...externLines,
    '',
    '| Order | Rule ID | Command / Operation | Required Outcome |',
    '| --- | --- | --- | --- |',
    ...behavior.rules.map(r => formatRuleRow(r, behavior.testIr.scenarios)),
    '',
    '## 3. Bottom Bread — Locked @CoArisingSpec Acceptance Oracles',
    '',
    ...bottomBread.lockedOracles.map(o => `- \`@CoArisingSpec(id="${o.specId}")\` — \`${o.command}\` → ${o.outcome} (${o.hasSecondaryWitness ? 'primary + anti-hardcoding secondary witness' : 'primary witness'})`),
    '',
  ].filter(l => l !== null).join('\n');
}

function writeOptionalOutput(outPath, content) {
  if (!outPath) return null;
  const absPath = resolve(outPath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content, 'utf8');
  return absPath;
}

export function buildSandwichContextPack({
  canonicalV2,
  dbFile = null,
  slotId,
  workspaceDir = null,
  outMd = null,
  outJson = null,
}) {
  const slot = canonicalV2.clozeSlots.find(s => s.slotId === slotId);
  if (!slot) {
    throw new Error(`V2_CONTEXT_PACK: unknown @cloze slot "${slotId}"`);
  }
  const behavior = canonicalV2.behaviors.find(b => b.target === slot.target);
  if (!behavior) {
    throw new Error(`V2_CONTEXT_PACK: behavior "${slot.target}" missing from Canonical Model v2`);
  }

  const graphNeighbors = dbFile && existsSync(dbFile)
    ? queryV2KnowledgeNeighbors(dbFile, `behavior:${behavior.target}`)
    : null;

  // Top bread: closed-over types, aggregate/port signatures
  const { aggregate, story, topBread } = buildTopBread(canonicalV2, behavior, graphNeighbors);

  // Middle: authoritative behavior rules, axioms, externs, caller contract, and editable @cloze bounds
  const clozeBounds = locateClozeBoundsInWorkspace(workspaceDir, slotId);
  const middle = buildMiddle(behavior, story, slotId, clozeBounds);

  // Bottom bread: locked @CoArisingSpec acceptance criteria
  const bottomBread = buildBottomBread(behavior);

  const pack = {
    schemaVersion: 'co-arising.context-pack/v2',
    canonicalSha256: canonicalV2.canonicalSha256,
    slotId,
    topBread,
    middle,
    bottomBread,
  };

  const markdown = renderSandwichMarkdown({
    canonicalV2,
    behavior,
    aggregate,
    story,
    slotId,
    clozeBounds,
    bottomBread,
  });

  const resolvedMd = writeOptionalOutput(outMd, markdown);
  const resolvedJson = writeOptionalOutput(outJson, JSON.stringify(pack, null, 2) + '\n');

  return { pack, markdown, outMd: resolvedMd, outJson: resolvedJson };
}
