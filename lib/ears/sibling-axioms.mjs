// Sibling invariant axiom merge (split from smt-encoder.mjs).

// TS-17: aggregate-level invariant axioms declared in a sibling slice
// penetrate every slice of the aggregate. Without this merge the
// invariant job only ever ran on the slice that happened to declare
// the axiom, and the other slices' folds were never checked against it.
export function mergeSiblingInvariantAxioms(spec, extraInvariantAxioms) {
  const seenAxiomKeys = new Set(
    (spec.axioms ?? [])
      .filter(a => a.kind === 'invariant')
      .map(a => a.canonicalExpr ?? JSON.stringify(a.expandedExpr)),
  );
  const mergedSiblingAxioms = [];
  for (const ax of extraInvariantAxioms ?? []) {
    if (!ax || ax.kind !== 'invariant' || !ax.expandedExpr) continue;
    const key = ax.canonicalExpr ?? JSON.stringify(ax.expandedExpr);
    if (seenAxiomKeys.has(key)) continue;
    seenAxiomKeys.add(key);
    mergedSiblingAxioms.push({
      ...ax,
      id: ax.id ? `agg_${ax.id}` : `agg_axiom_${mergedSiblingAxioms.length + 1}`,
    });
  }
  return mergedSiblingAxioms.length > 0
    ? { ...spec, axioms: [...(spec.axioms ?? []), ...mergedSiblingAxioms] }
    : spec;
}

