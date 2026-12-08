// Test IR builder and layer/path boundary checks extracted from compiler.mjs (#19, OPT-C2).
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

export function toSlug(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
    .replace(/[^A-Za-z0-9]+/gu, '-')
    .replace(/^-|-$/gu, '')
    .toLowerCase();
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

export function extractRulePostAssignments(rule) {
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

export function buildTestIrV2(spec, smt, firstHit, { sourceFile, sourceText }) {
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

export function checkPathLayerConstraint(filePath, specsPath, spec) {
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
