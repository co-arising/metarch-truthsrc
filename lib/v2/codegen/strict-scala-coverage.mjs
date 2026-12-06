// Coverage-manifest classification of strict-governance Scala files (target scala-cqrs-play-service-v2).
//
// A strict Scala file's coverage entry is a pure function of its path. Sharing that single source between init-v2
// (which registers a project) and the generator (which can re-align the compiler-owned generated entries) guarantees
// both classify a file identically.

const GENERATED_SCALA_PREFIX = 'generated-scaffold/scala/';

/** True for the compiler-owned generated Scala files of the strict target. */
export function isGeneratedStrictScalaFile(relPath) {
  return typeof relPath === 'string' && relPath.startsWith(GENERATED_SCALA_PREFIX) && relPath.endsWith('.scala');
}

/** One coverage-manifest entry: handwritten files are cloze-stage, generated files stage-3. */
export function classifyStrictScalaFile(relPath, ctxName) {
  const isHw = relPath.startsWith('handwritten/');
  if (relPath.includes('/domain/')) {
    return {
      path: relPath,
      branch: 'problem',
      tier: 'D1',
      stage: isHw ? 'stage-2-cloze' : 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: `${ctxName}.domain`,
      shadowMode: 'none',
      rationale: isHw ? 'Handwritten Scala domain computation isolation zone' : 'Generated Scala domain layer artifact',
    };
  }
  if (relPath.includes('/application/')) {
    return {
      path: relPath,
      branch: 'problem',
      tier: 'D2',
      stage: isHw ? 'stage-2-cloze' : 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: `${ctxName}.application`,
      shadowMode: 'none',
      rationale: isHw ? 'Bounded Scala @cloze application handler verified by locked ScalaTest oracle' : 'Generated Scala application layer artifact',
    };
  }
  if (relPath.includes('/infrastructure/')) {
    return {
      path: relPath,
      branch: 'solution',
      tier: 'S1',
      stage: isHw ? 'stage-2-cloze' : 'stage-3-generated',
      evidenceTier: 'E2',
      contractRef: `${ctxName}.infrastructure`,
      shadowMode: 'none',
      rationale: isHw ? 'Handwritten Scala infrastructure isolation adapter' : 'Generated Scala infrastructure layer artifact',
    };
  }
  return {
    path: relPath,
    branch: 'solution',
    tier: 'S2',
    stage: isHw ? 'stage-2-cloze' : 'stage-3-generated',
    evidenceTier: 'E3',
    contractRef: `${ctxName}.interfaces`,
    shadowMode: 'none',
    rationale: isHw ? 'Handwritten Scala DI/interface binding module' : 'Generated Scala Play/HTTP interface or DI composition root',
  };
}

/**
 * Drift between the generated Scala scaffold and governance/coverage-manifest.json, in the audit's own terms:
 * generated files without an entry (V2_UNCOVERED_FILE) and entries pointing at generated files that no longer
 * exist (V2_STALE_MANIFEST_ENTRY). Handwritten entries are a human governance decision and are never drift.
 */
export function diffStrictScalaCoverage(manifest, scaffoldPaths) {
  const files = Array.isArray(manifest?.files) ? manifest.files : [];
  const registered = new Set(files.map(entry => entry?.path));
  const uncovered = [...scaffoldPaths].filter(p => isGeneratedStrictScalaFile(p) && !registered.has(p)).sort();
  const stale = files
    .map(entry => entry?.path)
    .filter(p => isGeneratedStrictScalaFile(p) && !scaffoldPaths.has(p))
    .sort();
  return { uncovered, stale };
}

/**
 * The same manifest with its generated Scala entries aligned to the scaffold. Every other entry and every other
 * field are returned untouched: only the compiler-owned entries move, so the zero gray-zone invariant keeps holding
 * for generated files without the generator ever deciding anything about handwritten ones.
 */
export function syncStrictScalaCoverage(manifest, scaffoldPaths, ctxName) {
  const { uncovered, stale } = diffStrictScalaCoverage(manifest, scaffoldPaths);
  if (uncovered.length === 0 && stale.length === 0) return { manifest, added: [], removed: [] };
  const staleSet = new Set(stale);
  const files = (manifest.files ?? []).filter(entry => !staleSet.has(entry?.path));
  for (const rel of uncovered) files.push(classifyStrictScalaFile(rel, ctxName));
  return { manifest: { ...manifest, files }, added: uncovered, removed: stale };
}
