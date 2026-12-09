// Optional 4-field Query-First ADR rationale normalizer & lineage warning checks (#22, #29).
// Kept separate from structure-loader.mjs to preserve narrow deep-module boundaries (#19).

function canonicalizeRmEventRef(evRef, sourceAggregate) {
  const s = String(evRef).trim();
  if (sourceAggregate && s.startsWith(`${sourceAggregate}.`)) {
    return s.slice(sourceAggregate.length + 1);
  }
  return s;
}

export function findRationaleSourceEventsMismatch(rm) {
  const ratEvents = rm.rationale?.sourceEvents;
  const rmEvents = rm.sourceEvents;
  if (!ratEvents?.length || !rmEvents?.length) return null;
  const ratNorm = new Set(ratEvents.map(e => canonicalizeRmEventRef(e, rm.sourceAggregate)));
  const rmNorm = new Set(rmEvents.map(e => canonicalizeRmEventRef(e, rm.sourceAggregate)));
  const onlyInRationale = [...ratNorm].filter(e => !rmNorm.has(e)).sort((a, b) => a.localeCompare(b));
  const onlyInSourceEvents = [...rmNorm].filter(e => !ratNorm.has(e)).sort((a, b) => a.localeCompare(b));
  if (onlyInRationale.length === 0 && onlyInSourceEvents.length === 0) return null;
  return { onlyInRationale, onlyInSourceEvents };
}

export function isBareDerivedReadModelField(field) {
  if (String(field.source ?? '').trim() !== 'derived') return false;
  const hasFormula = typeof field.formula === 'string' && field.formula.trim().length > 0;
  const hasInputs = Array.isArray(field.inputs) && field.inputs.length > 0;
  const hasExamples = Array.isArray(field.examples) && field.examples.length > 0;
  return !hasFormula && !hasInputs && !hasExamples;
}

export function checkReadModelLineageIntegrity(readModels, diagnostics) {
  for (const rm of readModels) {
    const file = rm.sourceFile ?? null;
    for (const field of rm.fields ?? []) {
      if (isBareDerivedReadModelField(field)) {
        diagnostics.push({
          severity: 'warning',
          code: 'V2_READMODEL_BARE_DERIVED',
          file,
          message: `readModel "${rm.name}" field "${field.name}" uses bare "derived" without formula, inputs, or examples (use "derived:<name>" or declare formula/inputs/examples)`,
        });
      }
    }
    const mismatch = findRationaleSourceEventsMismatch(rm);
    if (mismatch) {
      const parts = [];
      if (mismatch.onlyInRationale.length > 0) parts.push(`only in rationale.sourceEvents: [${mismatch.onlyInRationale.join(', ')}]`);
      if (mismatch.onlyInSourceEvents.length > 0) parts.push(`only in sourceEvents: [${mismatch.onlyInSourceEvents.join(', ')}]`);
      diagnostics.push({
        severity: 'warning',
        code: 'V2_READMODEL_RATIONALE_EVENTS_MISMATCH',
        file,
        message: `readModel "${rm.name}" rationale.sourceEvents disagrees with sourceEvents (${parts.join('; ')})`,
      });
    }
  }
}

export function attachReadModelRationale(normalizedRm, rawRm, roleNameSet, diagnostics) {
  const raw = rawRm?.rationale;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return normalizedRm;
  const file = normalizedRm.sourceFile;
  const question = typeof raw.question === 'string' ? raw.question.trim() : '';
  const decision = typeof raw.decision === 'string' ? raw.decision.trim() : '';
  const actor = typeof raw.actor === 'string' ? raw.actor.trim() : '';
  const sourceEvents = Array.isArray(raw.sourceEvents) ? raw.sourceEvents.map(String) : [];
  if (!question || !decision || !actor) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_READMODEL_INCOMPLETE_RATIONALE',
      file,
      message: `readModel "${normalizedRm.name}" rationale requires non-empty question, decision, and actor`,
    });
    return normalizedRm;
  }
  if (roleNameSet.size > 0 && !roleNameSet.has(actor)) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_READMODEL_UNKNOWN_RATIONALE_ACTOR',
      file,
      message: `readModel "${normalizedRm.name}" rationale.actor references undeclared role "${actor}"`,
    });
  }
  normalizedRm.rationale = {
    question,
    decision,
    actor,
    ...(sourceEvents.length > 0 ? { sourceEvents } : {}),
  };
  return normalizedRm;
}
