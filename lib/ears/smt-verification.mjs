// Verification job script assembly (split from smt-encoder.mjs,
// module-shape ratchet): gap/conflict/invariant/dead-rule/witness jobs.
import { createSmtContext } from './smt-encoder.mjs';
import { mergeSiblingInvariantAxioms } from './sibling-axioms.mjs';

function sanitizeId(raw) {
  return raw.replace(/[^A-Za-z0-9_]/gu, '_');
}

function classifyRuleOutcome(rule) {
  const kinds = new Set(rule.actions.map(a => a.kind));
  const hasReject = rule.actions.some(a => a.kind === 'reject' && a.modality === 'SHALL');
  const hasPositive = rule.actions.some(a => ['emit', 'transition', 'dispatch', 'pin', 'respond', 'expose'].includes(a.kind) && a.modality === 'SHALL');
  const hasSucceedEmpty = rule.actions.some(a => a.kind === 'succeed-empty' && a.modality === 'SHALL');
  return { kinds, hasReject, hasPositive, hasSucceedEmpty };
}

function actionsConflict(r1, r2) {
  const o1 = classifyRuleOutcome(r1);
  const o2 = classifyRuleOutcome(r2);
  if ((o1.hasPositive && o2.hasReject) || (o2.hasPositive && o1.hasReject)) return true;
  if ((o1.hasPositive && o2.hasSucceedEmpty) || (o2.hasPositive && o1.hasSucceedEmpty)) return true;
  // Direct SHALL X vs SHALL NOT X conflict
  for (const a1 of r1.actions) {
    for (const a2 of r2.actions) {
      if (a1.kind === a2.kind && a1.modality !== a2.modality) {
        const t1 = a1.event ?? a1.target ?? a1.code ?? '';
        const t2 = a2.event ?? a2.target ?? a2.code ?? '';
        if (t1 === t2) return true;
      }
    }
  }
  return false;
}


function buildConflictJobs(command, rules, shared) {
  const { ctx, headerLines, baseDecls, axiomAsserts } = shared;
  const jobs = [];
  for (let i = 0; i < rules.length; i += 1) {
    for (let j = i + 1; j < rules.length; j += 1) {
      if (!actionsConflict(rules[i], rules[j])) continue;
      const g1 = ctx.encodeExpr(rules[i].expandedGuard);
      const g2 = ctx.encodeExpr(rules[j].expandedGuard);
      const smt2 = [
        ...headerLines,
        ...baseDecls,
        ...axiomAsserts,
        '(push 1)',
        `  (assert (! ${g1} :named ${sanitizeId(rules[i].id)}))`,
        `  (assert (! ${g2} :named ${sanitizeId(rules[j].id)}))`,
        '  (check-sat)',
        '  (get-model)',
        '(pop 1)',
      ].join('\n');
      jobs.push({ kind: 'conflict', command, ruleIds: [rules[i].id, rules[j].id], expect: 'unsat', smt2 });
    }
  }
  return jobs;
}

function buildGapJob(command, rules, shared) {
  if (rules.length === 0) return null;
  const { ctx, headerLines, baseDecls, axiomAsserts } = shared;
  const guards = rules.map(r => ctx.encodeExpr(r.expandedGuard));
  const disj = guards.length === 1 ? guards[0] : `(or ${guards.join(' ')})`;
  const smt2 = [
    ...headerLines,
    ...baseDecls,
    ...axiomAsserts,
    '(push 1)',
    `  (assert (not ${disj}))`,
    '  (check-sat)',
    '  (get-model)',
    '(pop 1)',
  ].join('\n');
  return { kind: 'gap', command, ruleIds: rules.map(r => r.id), expect: 'unsat', smt2 };
}

function buildInvariantJobs(command, rules, shared) {
  const { ctx, invariantAxioms, headerLines, nextDecls, axiomAsserts } = shared;
  if (invariantAxioms.length === 0) return [];
  const jobs = [];
  for (const rule of rules) {
    if (rule.post.length === 0) continue;
    const postAsserts = ctx.encodePostTransition(rule.post, '', '__next');
    const nextInvs = invariantAxioms.map(ax => ctx.encodeExpr(ax.expandedExpr, { suffix: '__next' }));
    const nextConj = nextInvs.length === 1 ? nextInvs[0] : `(and ${nextInvs.join(' ')})`;
    const smt2 = [
      ...headerLines,
      ...nextDecls,
      ...axiomAsserts,
      '(push 1)',
      `  (assert (! ${ctx.encodeExpr(rule.expandedGuard)} :named ${sanitizeId(rule.id)}))`,
      ...postAsserts.map(a => `  (assert ${a})`),
      `  (assert (not ${nextConj}))`,
      '  (check-sat)',
      '  (get-model)',
      '(pop 1)',
    ].join('\n');
    jobs.push({
      kind: 'invariant',
      command,
      ruleIds: [rule.id],
      axiomIds: invariantAxioms.map(a => a.id),
      expect: 'unsat',
      smt2,
    });
  }
  return jobs;
}

function buildReachabilityJobs(command, rules, shared) {
  const { ctx, headerLines, baseDecls, axiomAsserts } = shared;
  return rules.map(rule => {
    const g = ctx.encodeExpr(rule.expandedGuard);
    const smt2 = [
      ...headerLines,
      ...baseDecls,
      ...axiomAsserts,
      '(push 1)',
      `  (assert (! ${g} :named ${sanitizeId(rule.id)}))`,
      '  (check-sat)',
      '  (get-model)',
      '  (get-unsat-core)',
      '(pop 1)',
    ].join('\n');
    return { kind: 'reachability-and-witness', command, ruleIds: [rule.id], expect: 'sat', smt2 };
  });
}


export function buildVerificationScripts(rawSpec, { extraInvariantAxioms = [] } = {}) {
  const spec = mergeSiblingInvariantAxioms(rawSpec, extraInvariantAxioms);
  const ctx = createSmtContext(spec);
  const logic = spec.theory?.logic ?? 'QF_AUFLIA';
  const invariantAxioms = spec.axioms.filter(a => a.kind === 'invariant');

  // Group rules by command
  const commandGroups = new Map();
  for (const rule of spec.rules) {
    const cmd = rule.command ?? '*';
    if (!commandGroups.has(cmd)) commandGroups.set(cmd, []);
    commandGroups.get(cmd).push(rule);
  }

  const headerLines = [
    `; co-arising EARS 1.0 -> SMT-LIB 2 (${spec.target})`,
    '(set-option :produce-models true)',
    '(set-option :produce-unsat-cores true)',
    `(set-logic ${logic})`,
  ];
  const baseDecls = ctx.emitDeclarations({ suffixes: [''] });
  const nextDecls = ctx.emitDeclarations({ suffixes: ['', '__next'] });
  const axiomAsserts = invariantAxioms.map(ax => `(assert (! ${ctx.encodeExpr(ax.expandedExpr)} :named ${sanitizeId(ax.id)}))`);
  const shared = { ctx, invariantAxioms, headerLines, baseDecls, nextDecls, axiomAsserts };

  const jobs = [];
  for (const [command, rules] of commandGroups) {
    jobs.push(...buildConflictJobs(command, rules, shared));
    const gapJob = buildGapJob(command, rules, shared);
    if (gapJob) jobs.push(gapJob);
    jobs.push(...buildInvariantJobs(command, rules, shared));
    jobs.push(...buildReachabilityJobs(command, rules, shared));
  }

  // Combined reference .smt2 script for inspection & bilingual equivalence checking
  const combinedSmt2 = [
    ...headerLines,
    ...nextDecls,
    ...axiomAsserts,
    ...spec.rules.map(r => `; rule [${r.id}] (${r.command ?? '*'}): ${ctx.encodeExpr(r.expandedGuard)}`),
  ].join('\n');

  return { ctx, logic, jobs, combinedSmt2 };
}
