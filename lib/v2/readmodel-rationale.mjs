// Optional 4-field Query-First ADR rationale normalizer for readModels (#22).
// Kept separate from structure-loader.mjs to preserve narrow deep-module boundaries (#19).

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
