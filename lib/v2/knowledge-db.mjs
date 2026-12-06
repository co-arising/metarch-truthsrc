// Local SQLite knowledge dependency graph store for co-arising 2.0 Canonical Model v2.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const STORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  layer TEXT,
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS edges (
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  PRIMARY KEY (from_id, to_id, relation)
);
CREATE TABLE IF NOT EXISTS cloze_slots (
  slot_id TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  kind TEXT NOT NULL,
  layer TEXT NOT NULL,
  tier TEXT NOT NULL,
  rule_ids TEXT NOT NULL,
  provenance TEXT
);
CREATE TABLE IF NOT EXISTS file_coverage (
  path TEXT PRIMARY KEY,
  branch TEXT NOT NULL,
  tier TEXT NOT NULL,
  stage TEXT NOT NULL,
  evidence_tier TEXT NOT NULL,
  contract_ref TEXT,
  file_sha256 TEXT NOT NULL,
  human_signoff TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS truth_spans (
  node_id TEXT NOT NULL,
  truth_file TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  match_kind TEXT NOT NULL,
  PRIMARY KEY (node_id, truth_file, start_line, end_line)
);
CREATE TABLE IF NOT EXISTS code_spans (
  code_file TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  precision TEXT NOT NULL,
  anchor_tag TEXT,
  PRIMARY KEY (code_file, start_line, end_line, node_id)
);
CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(from_id);
CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_id);
CREATE INDEX IF NOT EXISTS idx_truth_spans_node ON truth_spans(node_id);
CREATE INDEX IF NOT EXISTS idx_truth_spans_file ON truth_spans(truth_file);
CREATE INDEX IF NOT EXISTS idx_code_spans_file ON code_spans(code_file);
CREATE INDEX IF NOT EXISTS idx_code_spans_node ON code_spans(node_id);
`;

function writePortsAndExternNodes(structures, putNode, putEdge) {
  for (const port of structures.ports ?? []) {
    putNode.run(`port:${port.name}`, 'port', port.name, 'application', JSON.stringify(port));
    for (const op of port.operations ?? []) {
      if (!op.authz) continue;
      const authzId = `authz:${port.name}.${op.name}`;
      putNode.run(authzId, 'authz-policy', `${port.name}.${op.name}`, 'interfaces', JSON.stringify({
        port: port.name, operation: op.name, callerKind: op.callerKind ?? 'human', authz: op.authz,
      }));
      putEdge.run(authzId, `port:${port.name}`, 'guards');
      for (const r of op.authz.allowedRoles ?? []) putEdge.run(authzId, `role:${r}`, 'allows_role');
    }
  }
  for (const ec of structures.externContracts ?? []) {
    const owner = ec.ownerPort || 'default';
    const ecId = `extern:${owner}.${ec.name}`;
    putNode.run(ecId, 'extern-contract', `${owner}.${ec.name}`, 'application', JSON.stringify(ec));
    if (ec.ownerPort) putEdge.run(ecId, `port:${ec.ownerPort}`, 'owned_by');
  }
}

function writeStructureTypesAndPorts(structures, putNode, putEdge) {
  for (const role of structures.roles ?? []) {
    const rName = typeof role === 'string' ? role : role.name;
    if (rName) putNode.run(`role:${rName}`, 'role', rName, 'interfaces', JSON.stringify(typeof role === 'string' ? { name: role } : role));
  }
  for (const ex of structures.exactTypes ?? []) putNode.run(`exact:${ex.name}`, 'exact-type', ex.name, 'domain', JSON.stringify(ex));
  for (const vo of structures.valueObjects ?? []) putNode.run(`vo:${vo.name}`, 'value-object', vo.name, 'domain', JSON.stringify(vo));
  for (const rm of structures.readModels ?? []) putNode.run(`readmodel:${rm.name}`, 'read-model', rm.name, 'application', JSON.stringify(rm));
  writePortsAndExternNodes(structures, putNode, putEdge);
}

function writeAggregatesAndFolds(structures, eventFolds, putNode, putEdge) {
  for (const agg of structures.aggregates ?? []) {
    const aggId = `agg:${agg.name}`;
    putNode.run(aggId, 'aggregate', agg.name, 'domain', JSON.stringify(agg));
    for (const cmd of agg.commands ?? []) {
      const cmdId = `cmd:${agg.name}.${cmd.name}`;
      putNode.run(cmdId, 'command', `${agg.name}.${cmd.name}`, 'domain', JSON.stringify(cmd));
      putEdge.run(aggId, cmdId, 'handles');
    }
    for (const ev of agg.events ?? []) {
      const evId = `event:${agg.name}.${ev.name}`;
      putNode.run(evId, 'event', `${agg.name}.${ev.name}`, 'domain', JSON.stringify(ev));
      putEdge.run(aggId, evId, 'emits');
    }
  }
  for (const fold of eventFolds ?? []) {
    const foldId = `fold:${fold.aggregate}.${fold.event}`;
    putNode.run(foldId, 'event-fold', `${fold.aggregate}.${fold.event}`, 'domain', JSON.stringify(fold));
    putEdge.run(foldId, `event:${fold.aggregate}.${fold.event}`, 'folds');
    putEdge.run(foldId, `agg:${fold.aggregate}`, 'updates');
  }
}

function writeSagaAndPipelineNodes(canonicalV2, putNode, putEdge) {
  const structures = canonicalV2.structures;
  const explicitSagas = structures.sagas ?? canonicalV2.sagas ?? [];
  if (explicitSagas.length > 0) {
    for (const s of explicitSagas) putNode.run(`saga:${s.name}`, 'saga', s.name, 'application', JSON.stringify(s));
  } else {
    for (const st of (structures.stories ?? []).filter(x => (x.dispatches ?? []).length >= 2)) {
      const sagaId = `saga:${st.name}`;
      putNode.run(sagaId, 'saga', `${st.name}Saga`, 'application', JSON.stringify({ name: `${st.name}Saga`, story: st.name, steps: st.dispatches }));
      putEdge.run(sagaId, `story:${st.name}`, 'orchestrates');
    }
  }
  for (const pl of structures.pipelines ?? canonicalV2.pipelines ?? []) {
    const pName = pl.name || pl.id;
    if (pName) putNode.run(`pipeline:${pName}`, 'pipeline', pName, 'application', JSON.stringify(pl));
  }
}

function writeStoriesAndOrchestration(canonicalV2, putNode, putEdge) {
  for (const st of canonicalV2.structures.stories ?? []) {
    const storyId = `story:${st.name}`;
    putNode.run(storyId, 'story', st.name, 'application', JSON.stringify(st));
    if (st.entryPort) putEdge.run(storyId, `port:${st.entryPort}`, 'uses_port');
    if (st.queryPort) putEdge.run(storyId, `port:${st.queryPort}`, 'uses_port');
    for (const d of st.dispatches ?? []) {
      const targetAgg = String(d).split('.')[0];
      if (targetAgg) putEdge.run(storyId, `agg:${targetAgg}`, 'dispatches');
    }
    for (const v of st.views ?? []) putEdge.run(storyId, `readmodel:${v}`, 'exposes');
    putEdge.run(storyId, `behavior:${st.name}`, 'implemented_by');
  }
  writeSagaAndPipelineNodes(canonicalV2, putNode, putEdge);
}

function writeNarrativeAndComplianceNodes(structures, putNode) {
  for (const uc of structures.useCases ?? []) {
    const ucId = uc.id || uc.name;
    if (ucId) putNode.run(`usecase:${ucId}`, 'use-case', uc.name || ucId, 'application', JSON.stringify(uc));
  }
  for (const j of structures.journeys ?? []) {
    const jName = j.name || j.id;
    if (jName) putNode.run(`journey:${jName}`, 'journey', jName, 'application', JSON.stringify(j));
  }
  if (structures.compliance) {
    const compName = structures.compliance.industry || 'compliance-policy';
    putNode.run(`compliance:${compName}`, 'compliance', compName, 'domain', JSON.stringify(structures.compliance));
  }
}

function writeEffectsAndNarrativeNodes(canonicalV2, putNode, putEdge) {
  const structures = canonicalV2.structures;
  const seenEffects = new Set();
  for (const eff of [...(structures.effects ?? []), ...(canonicalV2.effects ?? []), ...(canonicalV2.effectBindings?.effects ?? [])]) {
    const eName = eff.name || eff.id;
    if (!eName || seenEffects.has(eName)) continue;
    seenEffects.add(eName);
    putNode.run(`effect:${eName}`, 'effect', eName, 'infrastructure', JSON.stringify(eff));
  }
  for (const st of (structures.stories ?? []).filter(x => (x.pins ?? []).length > 0)) {
    if (seenEffects.has(st.name)) continue;
    seenEffects.add(st.name);
    const effId = `effect:${st.name}`;
    putNode.run(effId, 'effect', `${st.name}Effect`, 'infrastructure', JSON.stringify({
      name: `${st.name}Effect`, story: st.name, pins: st.pins,
      protocol: st.callerContract?.retryPolicy?.includes('three-phase') ? 'three-phase-reconcile' : 'idempotent-pin',
    }));
    putEdge.run(effId, `story:${st.name}`, 'effect_of');
  }
  writeNarrativeAndComplianceNodes(structures, putNode);
}

function writeBehaviorRules(beh, behId, putNode, putEdge) {
  for (const rule of beh.rules) {
    const ruleId = `rule:${beh.target}#${rule.id}`;
    putNode.run(ruleId, 'rule', rule.id, beh.layer, JSON.stringify({
      id: rule.id, command: rule.command, firstHitOrder: rule.firstHitOrder, actions: rule.actions,
    }));
    putEdge.run(behId, ruleId, 'contains_rule');
    for (const action of rule.actions) {
      if (action.kind === 'dispatch' && action.target) putEdge.run(behId, `agg:${action.target.split('.')[0]}`, 'dispatches');
      if (action.kind === 'expose' && action.view) putEdge.run(behId, `readmodel:${action.view}`, 'exposes');
    }
  }
}

function writeSingleBehavior(beh, putNode, putEdge) {
  const behId = `behavior:${beh.target}`;
  const channel = beh.theory?.codegenChannel === 'deterministic' ? '4A-deterministic' : '4B-cloze-handwritten';
  putNode.run(behId, 'behavior', beh.target, beh.layer, JSON.stringify({
    target: beh.target, kind: beh.kind, layer: beh.layer, channel,
    sourceFile: beh.sourceFile, theory: beh.theory, verification: beh.verification,
  }));
  if (beh.kind === 'slice') putEdge.run(behId, `agg:${beh.target.split('.')[0]}`, 'governs');
  for (const ax of beh.axioms ?? []) {
    const axId = `axiom:${beh.target}#${ax.id}`;
    putNode.run(axId, 'axiom', ax.id, beh.layer, JSON.stringify({
      id: ax.id, target: beh.target, kind: ax.kind, text: ax.text ?? ax.description ?? ax.id,
    }));
    putEdge.run(behId, axId, 'constrains_axiom');
  }
  writeBehaviorRules(beh, behId, putNode, putEdge);
}

function writeBehaviorAndClozeNodes(canonicalV2, priorProvenance, { putNode, putEdge, putCloze }) {
  for (const beh of canonicalV2.behaviors ?? []) {
    writeSingleBehavior(beh, putNode, putEdge);
  }
  for (const slot of canonicalV2.clozeSlots) {
    putCloze.run(slot.slotId, slot.target, slot.kind, slot.layer, slot.tier, JSON.stringify(slot.ruleIds), priorProvenance.get(slot.slotId) ?? null);
    putEdge.run(`cloze:${slot.slotId}`, `behavior:${slot.target}`, 'implements_cloze');
    putNode.run(`cloze:${slot.slotId}`, 'cloze-slot', slot.slotId, slot.layer, JSON.stringify(slot));
  }
}

export function writeV2KnowledgeGraph(dbFile, canonicalV2) {
  if (dbFile !== ':memory:') {
    mkdirSync(dirname(dbFile), { recursive: true });
  }
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(STORE_SCHEMA);
    db.exec('BEGIN IMMEDIATE');
    const priorProvenance = new Map();
    for (const row of db.prepare('SELECT slot_id, provenance FROM cloze_slots WHERE provenance IS NOT NULL').all()) {
      priorProvenance.set(row.slot_id, row.provenance);
    }
    db.exec('DELETE FROM metadata; DELETE FROM nodes; DELETE FROM edges; DELETE FROM cloze_slots;');

    const putMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
    putMeta.run('schemaVersion', 'co-arising.knowledge-v2/v1');
    putMeta.run('system', canonicalV2.system);
    putMeta.run('context', canonicalV2.context);
    putMeta.run('canonicalSha256', canonicalV2.canonicalSha256);

    const putNode = db.prepare('INSERT OR REPLACE INTO nodes (id, kind, name, layer, payload) VALUES (?, ?, ?, ?, ?)');
    const putEdge = db.prepare('INSERT OR IGNORE INTO edges (from_id, to_id, relation) VALUES (?, ?, ?)');
    const putCloze = db.prepare(
      'INSERT OR REPLACE INTO cloze_slots (slot_id, target, kind, layer, tier, rule_ids, provenance) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );

    writeStructureTypesAndPorts(canonicalV2.structures, putNode, putEdge);
    writeAggregatesAndFolds(canonicalV2.structures, canonicalV2.eventFolds, putNode, putEdge);
    writeStoriesAndOrchestration(canonicalV2, putNode, putEdge);
    writeEffectsAndNarrativeNodes(canonicalV2, putNode, putEdge);
    writeBehaviorAndClozeNodes(canonicalV2, priorProvenance, { putNode, putEdge, putCloze });

    db.exec('COMMIT');

    const nodeCount = db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n;
    const edgeCount = db.prepare('SELECT COUNT(*) AS n FROM edges').get().n;
    return { file: dbFile, nodeCount, edgeCount, clozeCount: canonicalV2.clozeSlots.length };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.close();
  }
}

export function queryV2KnowledgeNeighbors(dbFile, nodeId) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const nodeRow = db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId);
    const outgoing = db.prepare('SELECT to_id AS target, relation FROM edges WHERE from_id = ?').all(nodeId);
    const incoming = db.prepare('SELECT from_id AS source, relation FROM edges WHERE to_id = ?').all(nodeId);
    const relatedIds = [...new Set([...outgoing.map(r => r.target), ...incoming.map(r => r.source)])];
    const relatedNodes = relatedIds
      .map(id => db.prepare('SELECT * FROM nodes WHERE id = ?').get(id))
      .filter(Boolean)
      .map(r => ({ ...r, payload: JSON.parse(r.payload) }));
    return {
      node: nodeRow ? { ...nodeRow, payload: JSON.parse(nodeRow.payload) } : null,
      outgoing,
      incoming,
      relatedNodes,
    };
  } finally {
    db.close();
  }
}

export function readClozeProvenanceMap(dbFile) {
  const map = new Map();
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const rows = db.prepare('SELECT slot_id, provenance FROM cloze_slots').all();
    for (const row of rows) {
      if (row.provenance) {
        try {
          map.set(row.slot_id, JSON.parse(row.provenance));
        } catch {
          map.set(row.slot_id, null);
        }
      }
    }
    return map;
  } finally {
    db.close();
  }
}

export function recordClozeProvenance(dbFile, slotId, provenanceRecord) {
  const db = new DatabaseSync(dbFile);
  try {
    const existingRow = db.prepare('SELECT provenance FROM cloze_slots WHERE slot_id = ?').get(slotId);
    let prior = null;
    if (existingRow?.provenance) {
      try { prior = JSON.parse(existingRow.provenance); } catch { prior = null; }
    }
    const keepReview = prior?.blindReview
      && provenanceRecord.behaviorSha256
      && prior.blindReview.behaviorSha256 === provenanceRecord.behaviorSha256;
    const merged = {
      ...provenanceRecord,
      ...(keepReview ? { blindReview: prior.blindReview } : {}),
    };
    db.prepare('UPDATE cloze_slots SET provenance = ? WHERE slot_id = ?').run(JSON.stringify(merged), slotId);
    return true;
  } finally {
    db.close();
  }
}

export function recordClozeBlindReview(dbFile, slotId, reviewRecord) {
  const db = new DatabaseSync(dbFile);
  try {
    const existingRow = db.prepare('SELECT provenance FROM cloze_slots WHERE slot_id = ?').get(slotId);
    if (!existingRow) {
      throw new Error(`V2_TASK_UNKNOWN_SLOT: cloze slot "${slotId}" not found in knowledge DB`);
    }
    let prior = {};
    if (existingRow.provenance) {
      try { prior = JSON.parse(existingRow.provenance); } catch { prior = {}; }
    }
    const merged = {
      ...prior,
      blindReview: {
        verdict: reviewRecord.verdict,
        reviewer: reviewRecord.reviewer ?? 'blind-reviewer',
        notes: reviewRecord.notes ?? '',
        behaviorSha256: reviewRecord.behaviorSha256 ?? prior.behaviorSha256 ?? null,
        reviewedAt: new Date().toISOString(),
      },
    };
    db.prepare('UPDATE cloze_slots SET provenance = ? WHERE slot_id = ?').run(JSON.stringify(merged), slotId);
    return merged;
  } finally {
    db.close();
  }
}

export function writeV2CoverageLedger(dbFile, ledgerEntries) {
  if (dbFile !== ':memory:') {
    mkdirSync(dirname(dbFile), { recursive: true });
  }
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(STORE_SCHEMA);
    db.exec('BEGIN IMMEDIATE');
    db.exec('DELETE FROM file_coverage;');
    const stmt = db.prepare(
      'INSERT INTO file_coverage (path, branch, tier, stage, evidence_tier, contract_ref, file_sha256, human_signoff, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const now = new Date().toISOString();
    for (const row of ledgerEntries) {
      stmt.run(
        row.path,
        row.branch,
        row.tier,
        row.stage,
        row.evidenceTier,
        row.contractRef ?? null,
        row.fileSha256,
        row.humanSignoff ? JSON.stringify(row.humanSignoff) : null,
        now,
      );
    }
    db.exec('COMMIT');
    return { file: dbFile, count: ledgerEntries.length };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.close();
  }
}

export function writeV2TraceIndex(dbFile, { truthSpans = [], codeSpans = [] } = {}) {
  if (dbFile !== ':memory:') {
    mkdirSync(dirname(dbFile), { recursive: true });
  }
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(STORE_SCHEMA);
    db.exec('BEGIN IMMEDIATE');
    db.exec('DELETE FROM truth_spans; DELETE FROM code_spans;');
    const putTruth = db.prepare(
      'INSERT OR REPLACE INTO truth_spans (node_id, truth_file, start_line, end_line, match_kind) VALUES (?, ?, ?, ?, ?)',
    );
    for (const s of truthSpans) {
      putTruth.run(s.nodeId, s.truthFile, s.startLine, s.endLine, s.matchKind ?? 'declaration');
    }
    const putCode = db.prepare(
      'INSERT OR REPLACE INTO code_spans (code_file, start_line, end_line, node_id, precision, anchor_tag) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (const s of codeSpans) {
      putCode.run(s.codeFile, s.startLine, s.endLine, s.nodeId, s.precision ?? 'file-level', s.anchorTag ?? null);
    }
    db.exec('COMMIT');
    return { file: dbFile, truthSpanCount: truthSpans.length, codeSpanCount: codeSpans.length };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.close();
  }
}
