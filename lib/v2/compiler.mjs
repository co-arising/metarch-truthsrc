// Unified co-arising 2.0 EARS-Native Compiler:
// Orthogonal structures (YAML/JSON) + unique behaviors (.ears) -> SMT/Z3 Hard Gate -> Canonical Model v2.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parseEars } from '../ears/parser.mjs';
import { normalizeEars } from '../ears/normalize.mjs';
import { bindEarsSpec } from '../ears/binder.mjs';
import { verifyEarsWithSmt } from '../ears/clarification-card.mjs';
import { checkSolverAvailable } from '../ears/smt-solver.mjs';
import { projectStyleE } from '../ears/project-ac.mjs';
import { projectStyleB } from '../ears/project-table.mjs';
import { loadV2Structures } from './structure-loader.mjs';
import { buildEventPropagations, verifyV2DataLineage } from './lineage.mjs';
import { loadAndValidateReadsideBindings } from './readside-binding.mjs';
import { loadAndValidateTestingBindings } from './testing-binding.mjs';
import { emitSignoffDocs } from './signoff.mjs';
import { evaluatePrdCoverage } from './prd-coverage.mjs';
import { synthesizeFirstHitWitnesses } from './first-hit-witness.mjs';
import { writeV2KnowledgeGraph } from './knowledge-db.mjs';
import { enrichDiagnostics } from './diagnostics.mjs';

function toSlug(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
    .replace(/[^A-Za-z0-9]+/gu, '-')
    .replace(/^-|-$/gu, '')
    .toLowerCase();
}

function collectEarsFiles(inputPath, { includeZh = false } = {}) {
  const abs = resolve(inputPath);
  const st = statSync(abs);
  if (st.isFile()) return [abs];
  const files = [];
  const walk = dir => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.ears')) {
        if (!includeZh && entry.name.endsWith('.zh.ears')) continue;
        files.push(full);
      }
    }
  };
  walk(abs);
  return files;
}

function formatOutcomeSummary(rule) {
  return rule.actions.map(a => {
    const prefix = a.modality === 'SHALL_NOT' ? 'forbid ' : '';
    switch (a.kind) {
      case 'reject': return `${prefix}reject ${a.code}`;
      case 'emit': return `${prefix}emit ${a.event}`;
      case 'transition': return `${prefix}transition -> ${a.value?.value ?? ''}`;
      case 'succeed-empty': return `${prefix}succeed-empty`;
      case 'keep': return `${prefix}keep invariant`;
      case 'pin': return `${prefix}pin ${a.artifact}`;
      case 'dispatch': return `${prefix}dispatch ${a.target}`;
      case 'respond': return `${prefix}respond ${a.response}`;
      case 'expose': return `${prefix}expose ${a.view}`;
      default: return a.kind;
    }
  }).join(' and ');
}

function extractRulePostAssignments(rule) {
  const assignments = [];
  for (const act of rule.actions) {
    if (act.kind === 'transition' && act.modality === 'SHALL' && act.path) {
      const segments = [];
      let cur = act.path;
      while (cur.kind === 'member') {
        segments.unshift(cur.field);
        cur = cur.object;
      }
      if (cur.kind === 'var') segments.unshift(cur.name);
      assignments.push({
        target: { segments, index: null },
        value: act.value,
        source: 'transition',
      });
    }
  }
  for (const p of rule.post) {
    assignments.push({
      target: p.canonicalTarget,
      value: p.canonicalValue,
      source: 'post',
    });
  }
  return assignments;
}

function buildTestIrV2(spec, smt, firstHit, { sourceFile, sourceText }) {
  const sourceSha256 = createHash('sha256').update(sourceText).digest('hex');
  const [aggregateOrStory, ...sliceParts] = spec.target.split('.');
  const sliceName = sliceParts.join('.') || null;

  const commandGroups = new Map();
  for (const rule of spec.rules) {
    const cmd = rule.command ?? spec.target;
    if (!commandGroups.has(cmd)) commandGroups.set(cmd, []);
    commandGroups.get(cmd).push(rule);
  }

  const scenarios = [];
  for (const [command, rules] of commandGroups) {
    const ruleIds = rules.map(r => r.id);
    const examples = rules.map((rule, orderIdx) => {
      const fh = firstHit.byRuleId.get(rule.id);
      return {
        ruleId: rule.id,
        firstHitOrder: orderIdx,
        pattern: rule.pattern,
        witness: fh?.primary ?? { scalars: {}, mapEntries: {}, externs: {} },
        secondaryWitness: fh?.secondary ?? null,
        boundaryWitnesses: fh?.boundaries ?? [],
        outcome: formatOutcomeSummary(rule),
        actions: rule.canonicalActions,
        post: extractRulePostAssignments(rule),
      };
    });

    scenarios.push({
      id: `${toSlug(command)}-oracle`,
      kind: spec.layer === 'application' ? 'application' : 'outline',
      command,
      title: `${spec.target} — ${command} First-Hit executable oracle`,
      ruleIds,
      tags: [
        ...ruleIds.map(id => `@spec:${id}`),
        smt.logic === 'QF_NIA' ? '@z3-witness:QF_NIA' : '@z3-witness',
      ],
      examples,
    });
  }

  for (const prop of smt.bmc?.properties ?? []) {
    scenarios.push({
      id: prop.id,
      kind: 'bmc',
      command: spec.target,
      title: prop.description,
      ruleIds: [prop.setterRuleId, prop.consumerRuleId].filter(Boolean),
      tags: [
        ...[prop.setterRuleId, prop.consumerRuleId].filter(Boolean).map(id => `@spec:${id}`),
        `@bmc:${prop.steps}-step`,
      ],
      bmc: { steps: prop.steps, status: prop.status, passed: prop.passed },
      examples: [],
    });
  }

  const testIr = {
    schemaVersion: 'co-arising.test-ir/v2',
    meta: {
      sourceFile,
      sourceSha256,
      canonicalSha256: spec.canonicalSha256,
      kind: spec.kind,
      layer: spec.layer,
      target: spec.target,
      aggregate: spec.kind === 'slice' ? aggregateOrStory : null,
      slice: sliceName,
      story: spec.kind === 'story' ? toSlug(spec.target) : null,
      solver: smt.solver,
      logic: smt.logic,
      verified: true,
    },
    scenarios,
  };
  testIr.sha256 = createHash('sha256').update(JSON.stringify(testIr)).digest('hex');
  return testIr;
}

function classifyCodegenChannel(spec) {
  if (spec.layer === 'application') {
    return { tier: spec.theory.externCount > 0 ? 'L3' : spec.theory.tier, codegenChannel: 'cloze-tdd' };
  }
  if (spec.theory.tier === 'L1' && spec.theory.externCount === 0) {
    return { tier: 'L1', codegenChannel: 'deterministic' };
  }
  return {
    tier: spec.theory.externCount > 0 ? 'L3' : 'L2',
    codegenChannel: 'cloze-tdd',
  };
}

const APPLICATION_ONLY_ACTIONS = new Set(['pin', 'dispatch', 'respond', 'expose']);
const DOMAIN_ONLY_ACTIONS = new Set(['emit', 'transition']);

function resolveRelativeDirSegments(specsPath, filePath) {
  const absRoot = resolve(specsPath);
  try {
    if (!statSync(absRoot).isDirectory()) return [];
    const relDir = dirname(relative(absRoot, filePath));
    return relDir && relDir !== '.' ? relDir.split(/[\\/]+/u).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function checkRuleActionLayerConstraints(filePath, spec, diagnostics) {
  for (const rule of spec.rules ?? []) {
    for (const act of rule.actions ?? []) {
      if (spec.layer === 'domain' && APPLICATION_ONLY_ACTIONS.has(act.kind)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_LAYER_ACTION_VIOLATION',
          file: filePath,
          span: rule.span,
          target: spec.target,
          message: `domain rule [${rule.id}] on "${spec.target}" must not use application action "${act.kind}"`,
        });
      }
      if (spec.layer === 'application' && DOMAIN_ONLY_ACTIONS.has(act.kind)) {
        diagnostics.push({
          severity: 'error',
          code: 'V2_LAYER_ACTION_VIOLATION',
          file: filePath,
          span: rule.span,
          target: spec.target,
          message: `application rule [${rule.id}] on "${spec.target}" must not mutate aggregate directly with "${act.kind}" (use dispatch instead)`,
        });
      }
    }
  }
}

function checkPathLayerConstraint(filePath, specsPath, spec) {
  const diagnostics = [];
  const segments = resolveRelativeDirSegments(specsPath, filePath);
  const inDomainDir = segments.includes('domain');
  const inApplicationDir = segments.includes('application') || segments.includes('stories');

  if (inDomainDir && inApplicationDir) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_PATH_LAYER_MISMATCH',
      file: filePath,
      span: spec.span,
      target: spec.target,
      message: `spec "${spec.target}" sits under ambiguous nested layer path "${segments.join('/')}"`,
    });
    return diagnostics;
  }

  if (inDomainDir && (spec.layer !== 'domain' || spec.kind === 'story')) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_PATH_LAYER_MISMATCH',
      file: filePath,
      span: spec.span,
      target: spec.target,
      message: `spec "${spec.target}" (kind=${spec.kind}, layer=${spec.layer}) is placed under domain/ but domain/ only allows domain-layer aggregate behaviors`,
    });
  }

  if (inApplicationDir && (spec.layer !== 'application' || spec.kind !== 'story')) {
    diagnostics.push({
      severity: 'error',
      code: 'V2_PATH_LAYER_MISMATCH',
      file: filePath,
      span: spec.span,
      target: spec.target,
      message: `spec "${spec.target}" (kind=${spec.kind}, layer=${spec.layer}) is placed under ${segments.join('/')}/ but application/stories only allows "story ... layer application"`,
    });
  }

  checkRuleActionLayerConstraints(filePath, spec, diagnostics);
  return diagnostics;
}

const DEFAULT_COMPILE_V2_OPTIONS = {
  truthRoot: null,
  structuresDir: null,
  specsPath: null,
  bindingsPath: null,
  outFile: null,
  dbFile: null,
  solver: 'z3',
  bmcSteps: 4,
  checkGaps: true,
  includeZh: false,
  checkBilingual: true,
  outAcDir: null,
  outTablesDir: null,
  outSignoffDir: null,
  projectionLang: 'zh',
  strictLineage: false,
  strictExternProtocol: false,
  strictPrdCoverage: false,
  projectRoot: null,
};

function resolveCompileV2Options(opts = {}) {
  const m = { ...DEFAULT_COMPILE_V2_OPTIONS };
  for (const [k, v] of Object.entries(opts)) {
    if (v !== undefined) m[k] = v;
  }
  const effStructuresDir = m.structuresDir ?? m.truthRoot;
  const effSpecsPath = m.specsPath ?? m.truthRoot;
  if (!effStructuresDir) throw new Error('compileCanonicalV2 requires structuresDir or truthRoot');
  if (!effSpecsPath) throw new Error('compileCanonicalV2 requires specsPath or truthRoot');
  return {
    ...m,
    effStructuresDir,
    effSpecsPath,
    effBindingsPath: m.bindingsPath ?? m.truthRoot ?? null,
    excludeBindingsFromStructures: Boolean(m.truthRoot && !m.structuresDir),
    effectiveAcDir: m.outAcDir ?? (m.outSignoffDir ? join(resolve(m.outSignoffDir), 'ac') : null),
    effectiveTablesDir: m.outTablesDir ?? (m.outSignoffDir ? join(resolve(m.outSignoffDir), 'tables') : null),
  };
}

function prepareSpecsForCompile(specFiles, effSpecsPath, symbolTable, sourceCache) {
  // TS-17 pre-pass: parse & bind all specs first so aggregate-level invariant axioms
  // from sibling slices can penetrate slices with zero local axioms blocks.
  const preparedSpecs = [];
  const aggInvariantsByAggName = new Map();
  for (const filePath of specFiles) {
    const sourceText = readFileSync(filePath, 'utf8');
    sourceCache.set(filePath, sourceText);
    const ast = parseEars(sourceText, { file: filePath });
    const normalized = normalizeEars(ast);
    const bound = bindEarsSpec(normalized, symbolTable, { strictDomainBoundary: true });
    const layerDiagnostics = checkPathLayerConstraint(filePath, effSpecsPath, bound);
    preparedSpecs.push({ filePath, sourceText, normalized, bound, layerDiagnostics });
    if (bound.kind === 'slice' && bound.target) {
      const aName = bound.target.split('.')[0];
      const invs = (bound.axioms ?? []).filter(ax => ax.kind === 'invariant' && ax.expandedExpr);
      if (invs.length > 0) {
        if (!aggInvariantsByAggName.has(aName)) aggInvariantsByAggName.set(aName, []);
        aggInvariantsByAggName.get(aName).push(...invs);
      }
    }
  }
  return { preparedSpecs, aggInvariantsByAggName };
}

function checkBilingualSibling(filePath, normalized, bound, ctx) {
  const { checkBilingual, sourceCache, bilingualChecks, allDiagnostics } = ctx;
  if (!checkBilingual || filePath.endsWith('.zh.ears')) return;
  const zhSibling = filePath.replace(/\.ears$/u, '.zh.ears');
  if (!existsSync(zhSibling)) return;
  const zhSource = readFileSync(zhSibling, 'utf8');
  sourceCache.set(zhSibling, zhSource);
  const zhNorm = normalizeEars(parseEars(zhSource, { file: zhSibling }));
  const equivalent = zhNorm.canonicalSha256 === normalized.canonicalSha256;
  bilingualChecks.push({
    enFile: basename(filePath),
    zhFile: basename(zhSibling),
    equivalent,
    enSha256: normalized.canonicalSha256,
    zhSha256: zhNorm.canonicalSha256,
  });
  if (!equivalent) {
    allDiagnostics.push({
      severity: 'error',
      code: 'V2_BILINGUAL_DRIFT',
      file: zhSibling,
      span: zhNorm.span,
      target: bound.target,
      message: `bilingual drift detected between "${basename(filePath)}" (${normalized.canonicalSha256.slice(0, 12)}) and "${basename(zhSibling)}" (${zhNorm.canonicalSha256.slice(0, 12)})`,
    });
  }
}

function emitSpecSignoffProjections(bound, filePath, sourceText, ctx) {
  const { effectiveAcDir, effectiveTablesDir, projectionLang, projections } = ctx;
  const specSlug = basename(filePath).replace(/\.zh\.ears$/u, '').replace(/\.ears$/u, '');
  if (effectiveAcDir) {
    const ac = projectStyleE(bound, { sourceFile: basename(filePath), sourceText, lang: projectionLang });
    const dest = join(resolve(effectiveAcDir), `${specSlug}.md`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, ac.content, 'utf8');
    projections.push({ kind: 'style-e-ac', target: bound.target, file: dest, sourceSha256: ac.sourceSha256 });
  }
  if (effectiveTablesDir) {
    const tbl = projectStyleB(bound, { sourceFile: basename(filePath), sourceText });
    const dest = join(resolve(effectiveTablesDir), `${specSlug}.md`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, tbl.content, 'utf8');
    projections.push({ kind: 'style-b-dmn-table', target: bound.target, file: dest, sourceSha256: tbl.sourceSha256 });
  }
}

function buildCompiledBehaviorRecord(bound, { filePath, smt, channel, aggStruct, externContracts, testIr }) {
  return {
    schemaVersion: 'co-arising.ears-ir/v2',
    kind: bound.kind,
    layer: bound.layer,
    target: bound.target,
    sourceFile: basename(filePath),
    hitPolicy: 'FIRST',
    theory: {
      tier: channel.tier,
      logic: smt.logic,
      codegenChannel: channel.codegenChannel,
      hasNonlinearMul: bound.theory.hasNonlinearMul,
      hasMultiStepBmc: bound.theory.hasMultiStepBmc,
      externCount: bound.theory.externCount,
    },
    verification: {
      solver: smt.solver,
      passed: true,
      bmcSteps: smt.bmc?.steps ?? 0,
      canonicalSha256: bound.canonicalSha256,
    },
    axioms: bound.axioms.map(ax => (
      ax.kind === 'invariant'
        ? { id: ax.id, kind: ax.kind, expr: ax.canonicalExpr }
        : { id: ax.id, kind: ax.kind, actions: ax.canonicalActions }
    )),
    externs: bound.externs.map((ext, index) => {
      const ec = externContracts.find(c => c.name === ext.name);
      const isTyped = ec?.returnsResolvedType && ec.returnsResolvedType.kind !== 'bool';
      return {
        index,
        name: ext.name,
        params: ext.params ?? [],
        ...(isTyped ? { returns: ec.returns, returnsResolvedType: ec.returnsResolvedType } : {}),
        gloss: ext.gloss ?? null,
      };
    }),
    where: bound.where.map(w => ({ name: w.name, gloss: w.gloss ?? null })),
    rules: bound.rules.map((r, idx) => ({
      id: r.id,
      firstHitOrder: idx,
      pattern: r.pattern,
      command: r.command,
      ...(r.triggerKind === 'event' ? { triggerKind: 'event' } : {}),
      guard: r.canonicalGuard,
      actions: r.canonicalActions,
      post: extractRulePostAssignments(r),
    })),
    eventPropagations: buildEventPropagations(bound, aggStruct),
    testIr,
  };
}

function compileSinglePreparedSpec(entry, ctx) {
  const { filePath, sourceText, normalized, bound, layerDiagnostics } = entry;
  const { cfg, ensureSolver, aggByName, aggInvariantsByAggName, loaded, allDiagnostics, clarificationCards, behaviors, clozeSlots, ruleLocMap } = ctx;

  checkBilingualSibling(filePath, normalized, bound, ctx);
  for (const d of bound.diagnostics) allDiagnostics.push({ ...d, file: filePath, target: bound.target });
  for (const d of layerDiagnostics) allDiagnostics.push(d);
  if ([...bound.diagnostics, ...layerDiagnostics].some(d => d.severity === 'error')) return 'continue';

  const solverStatus = ensureSolver();
  if (!solverStatus.available) {
    allDiagnostics.push({
      severity: 'error',
      code: 'V2_SOLVER_MISSING',
      file: filePath,
      span: bound.span,
      target: bound.target,
      message: `SMT solver "${cfg.solver}" is unavailable: ${solverStatus.guidance}`,
    });
    return 'break';
  }
  const smt = verifyEarsWithSmt(bound, { solver: cfg.solver, bmcSteps: cfg.bmcSteps, checkGaps: cfg.checkGaps });
  if (!smt.passed) {
    clarificationCards.push(...smt.clarificationCards);
    allDiagnostics.push({
      severity: 'error',
      code: 'V2_SMT_GATE_FAILED',
      file: filePath,
      span: bound.span,
      target: bound.target,
      message: `SMT verification failed for "${bound.target}" (${smt.findings.length} finding(s)); Canonical Model v2 emission blocked`,
    });
    return 'continue';
  }

  const sliceAggName = bound.kind === 'slice' && bound.target ? bound.target.split('.')[0] : null;
  const siblingInvariants = sliceAggName ? (aggInvariantsByAggName.get(sliceAggName) ?? []) : [];
  const firstHit = synthesizeFirstHitWitnesses(bound, { solver: cfg.solver, extraInvariantAxioms: siblingInvariants });
  for (const sh of firstHit.shadowedRules) {
    const shRule = bound.rules.find(r => r.id === sh.ruleId);
    allDiagnostics.push({
      severity: 'error',
      code: 'V2_FIRST_HIT_SHADOWED_RULE',
      file: filePath,
      span: shRule?.span ?? bound.span,
      target: bound.target,
      message: `rule [${sh.ruleId}] on "${bound.target}.${sh.command}" is unreachable under DMN First-Hit priority (shadowed by earlier rules)`,
    });
  }
  if (firstHit.shadowedRules.length > 0) return 'continue';

  const channel = classifyCodegenChannel(bound);
  const aggStruct = sliceAggName ? (aggByName.get(sliceAggName) ?? null) : null;
  const testIr = buildTestIrV2(bound, smt, firstHit, { sourceFile: basename(filePath), sourceText });
  emitSpecSignoffProjections(bound, filePath, sourceText, ctx);

  behaviors.push(buildCompiledBehaviorRecord(bound, {
    filePath, smt, channel, aggStruct,
    externContracts: loaded.structures.externContracts ?? [],
    testIr,
  }));
  for (const r of bound.rules) ruleLocMap.set(`${bound.target}#${r.id}`, { file: filePath, span: r.span });
  if (channel.codegenChannel === 'cloze-tdd') {
    clozeSlots.push({
      slotId: toSlug(bound.target),
      target: bound.target,
      kind: bound.kind,
      layer: bound.layer,
      tier: channel.tier,
      ruleIds: bound.rules.map(r => r.id),
    });
  }
  return 'ok';
}

function collectMutatedTrackedFields(assignments, trackedStateFields) {
  const mutated = [];
  for (const a of assignments ?? []) {
    if (a.target?.index) continue;
    const segs = a.target?.segments ?? [];
    let sf = null;
    if (segs.length > 1 && segs[0] === 'state') sf = segs[1];
    else if (segs.length === 1) sf = segs[0];
    if (sf && trackedStateFields.has(sf)) mutated.push(sf);
  }
  return mutated;
}

function checkSingleReadModelFolds(rm, foldsByAgg, readModelSourceFiles, allDiagnostics) {
  if (!rm.sourceAggregate || !Array.isArray(rm.sourceEvents) || rm.sourceEvents.length === 0) return;
  const subscribed = new Set(rm.sourceEvents);
  const trackedStateFields = new Set();
  for (const f of rm.fields ?? []) {
    const m = String(f.source ?? '').match(/^stateField:([A-Za-z0-9_]+)$/u);
    if (m) trackedStateFields.add(m[1]);
  }
  if (trackedStateFields.size === 0) return;
  for (const ef of foldsByAgg.get(rm.sourceAggregate) ?? []) {
    if (subscribed.has(ef.event) || subscribed.has(`${ef.aggregate}.${ef.event}`)) continue;
    const mutated = collectMutatedTrackedFields(ef.assignments, trackedStateFields);
    if (mutated.length > 0) {
      allDiagnostics.push({
        severity: 'warning',
        code: 'V2_READMODEL_UNSUBSCRIBED_FOLD_EVENT',
        file: readModelSourceFiles?.[rm.name] ?? null,
        message: `readModel "${rm.name}" tracks stateField [${[...new Set(mutated)].join(', ')}] on "${rm.sourceAggregate}", but its sourceEvents omits "${ef.event}" which mutates those fields`,
      });
    }
  }
}

function checkUnsubscribedReadModelFolds(loaded, eventFolds, allDiagnostics) {
  const foldsByAgg = new Map();
  for (const ef of eventFolds ?? []) {
    if (!foldsByAgg.has(ef.aggregate)) foldsByAgg.set(ef.aggregate, []);
    foldsByAgg.get(ef.aggregate).push(ef);
  }
  for (const rm of loaded.structures.readModels ?? []) {
    checkSingleReadModelFolds(rm, foldsByAgg, loaded.readModelSourceFiles, allDiagnostics);
  }
}

function computeCompileOpenDebt(structures, behaviors) {
  const specifiedStorySet = new Set(behaviors.filter(b => b.kind === 'story').map(b => b.target));
  const openHotspots = (structures.eventFlow?.hotspots ?? [])
    .filter(h => h.status === 'open')
    .map(h => ({ id: h.id, question: h.question, blocking: Boolean(h.blocking) }));
  const unverifiedExterns = (structures.externContracts ?? [])
    .filter(ec => ec.protocol && (!ec.protocol.verification || ec.protocol.verification.tier === 'unverified'))
    .map(ec => ({ name: ec.name, ownerPort: ec.ownerPort ?? null, transport: ec.protocol.transport, tier: ec.protocol.verification?.tier ?? 'unverified' }));
  const narrativeOnlyStories = (structures.stories ?? [])
    .filter(st => st.status !== 'deferred' && !st.waiveBehavior && !specifiedStorySet.has(st.name))
    .map(st => st.name);
  return {
    openHotspots,
    unverifiedExterns,
    narrativeOnlyStories,
    totalCount: openHotspots.length + unverifiedExterns.length + narrativeOnlyStories.length,
  };
}

function assembleAndPersistCanonical(loaded, behaviors, ctx) {
  const { cfg, foldResult, readsideResult, testingResult, prdCoverageResult, clozeSlots, projections, bilingualChecks, enrichedDiagnostics } = ctx;
  const deterministicCount = behaviors.filter(b => b.theory.codegenChannel === 'deterministic').length;
  const corePayload = {
    schemaVersion: 'co-arising.canonical/v2',
    system: loaded.system,
    subdomain: loaded.subdomain,
    ...(loaded.subdomainType ? { subdomainType: loaded.subdomainType } : {}),
    context: loaded.context,
    structures: loaded.structures,
    behaviors,
    eventFolds: foldResult.eventFolds,
    lineage: foldResult.lineage,
    ...(readsideResult.readside ? { readside: readsideResult.readside } : {}),
    ...(testingResult.testing ? { testing: testingResult.testing } : {}),
    ...(prdCoverageResult.report ? { prdCoverage: prdCoverageResult.report } : {}),
    clozeSlots,
    verificationSummary: {
      solver: cfg.solver,
      passed: true,
      behaviorCount: behaviors.length,
      deterministicCount,
      clozeCount: behaviors.length - deterministicCount,
    },
  };
  const canonicalSha256 = createHash('sha256').update(JSON.stringify(corePayload)).digest('hex');
  const { schemaVersion, system, subdomain, subdomainType, context, ...restPayload } = corePayload;
  const canonical = {
    schemaVersion, system, subdomain,
    ...(subdomainType ? { subdomainType } : {}),
    context, canonicalSha256, ...restPayload,
  };

  if (cfg.outSignoffDir) projections.push(...emitSignoffDocs(canonical, cfg.outSignoffDir));
  let writtenOut = null;
  if (cfg.outFile) {
    writtenOut = resolve(cfg.outFile);
    mkdirSync(dirname(writtenOut), { recursive: true });
    writeFileSync(writtenOut, JSON.stringify(canonical, null, 2) + '\n', 'utf8');
  }
  const dbInfo = cfg.dbFile
    ? writeV2KnowledgeGraph(cfg.dbFile === ':memory:' ? ':memory:' : resolve(cfg.dbFile), canonical)
    : null;

  return {
    schemaVersion: 'co-arising.compile-v2-result/v1',
    passed: true,
    blocked: false,
    outFile: writtenOut,
    dbInfo,
    canonical,
    openDebt: computeCompileOpenDebt(loaded.structures, behaviors),
    bilingualChecks,
    projections,
    diagnostics: enrichedDiagnostics,
    clarificationCards: [],
  };
}

export function compileCanonicalV2(options = {}) {
  const cfg = resolveCompileV2Options(options);
  const loaded = loadV2Structures(cfg.effStructuresDir, {
    strictExternProtocol: cfg.strictExternProtocol,
    excludeBindings: cfg.excludeBindingsFromStructures,
  });
  const allDiagnostics = [...loaded.diagnostics];
  const readsideResult = loadAndValidateReadsideBindings(cfg.effBindingsPath, loaded.structures);
  allDiagnostics.push(...readsideResult.diagnostics);
  const testingResult = loadAndValidateTestingBindings(cfg.effBindingsPath, loaded.structures);
  allDiagnostics.push(...testingResult.diagnostics);

  const clarificationCards = [];
  const sourceCache = new Map();
  const projections = [];
  const bilingualChecks = [];
  const specFiles = collectEarsFiles(cfg.effSpecsPath, { includeZh: cfg.includeZh });
  if (specFiles.length === 0) {
    allDiagnostics.push({ severity: 'error', code: 'V2_NO_SPECS', message: `no *.ears specification files found at "${cfg.effSpecsPath}"` });
  }

  let solverChecked = null;
  const ensureSolver = () => {
    if (solverChecked === null) solverChecked = checkSolverAvailable(cfg.solver);
    return solverChecked;
  };
  const aggByName = new Map(loaded.structures.aggregates.map(a => [a.name, a]));
  const behaviors = [];
  const clozeSlots = [];
  const ruleLocMap = new Map();
  const { preparedSpecs, aggInvariantsByAggName } = prepareSpecsForCompile(specFiles, cfg.effSpecsPath, loaded.symbolTable, sourceCache);

  const compileCtx = {
    cfg, checkBilingual: cfg.checkBilingual, effectiveAcDir: cfg.effectiveAcDir, effectiveTablesDir: cfg.effectiveTablesDir,
    projectionLang: cfg.projectionLang, ensureSolver, aggByName, aggInvariantsByAggName, loaded,
    sourceCache, bilingualChecks, projections, allDiagnostics, clarificationCards, behaviors, clozeSlots, ruleLocMap,
  };
  for (const entry of preparedSpecs) {
    if (compileSinglePreparedSpec(entry, compileCtx) === 'break') break;
  }

  const foldResult = verifyV2DataLineage(behaviors, loaded.structures, ruleLocMap, { strictLineage: cfg.strictLineage });
  allDiagnostics.push(...foldResult.diagnostics);
  checkUnsubscribedReadModelFolds(loaded, foldResult.eventFolds, allDiagnostics);

  const prdCoverageResult = evaluatePrdCoverage({
    structures: loaded.structures, behaviors, projectRoot: cfg.projectRoot,
    structuresDir: cfg.effStructuresDir, strictPrdCoverage: cfg.strictPrdCoverage,
  });
  allDiagnostics.push(...prdCoverageResult.diagnostics);

  const enrichedDiagnostics = enrichDiagnostics(allDiagnostics, sourceCache);
  if (enrichedDiagnostics.some(d => d.severity === 'error')) {
    return {
      schemaVersion: 'co-arising.compile-v2-result/v1',
      passed: false, blocked: true, outFile: null, dbInfo: null, canonical: null,
      bilingualChecks, projections, diagnostics: enrichedDiagnostics, clarificationCards,
    };
  }

  return assembleAndPersistCanonical(loaded, behaviors, {
    cfg, foldResult, readsideResult, testingResult, prdCoverageResult,
    clozeSlots, projections, bilingualChecks, enrichedDiagnostics,
  });
}
