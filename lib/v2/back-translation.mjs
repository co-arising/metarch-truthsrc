// Layer 2 Blind Back-Translation ("No Silent Gaps") for co-arising 2.0.
// Mode A: Deterministically extracts a strictly PRD-stripped blind reverse-PRD packet & draft
//         from compiled canonical-v2.json (zero PRD/legacy-anchor leakage).
// Mode B: Compares an original PRD (EN or ZH/CJK) clause-by-clause against a blind back-translated
//         PRD to surface candidate missing requirements and potential semantic drift (read-only).
import { deriveStateApiRoutes, deriveStoryHttpRoutes } from './codegen/onion-routes.mjs';

export {
  renderBackTranslationDeltaMarkdownV2,
  renderBackTranslationHumanV2,
  renderBlindBackTranslationMarkdownV2,
  writeBackTranslationFiles,
} from './back-translation/_internal/render.mjs';

const FORBIDDEN_LEAK_KEYS = [
  'prdRequirements',
  'prdRefs',
  'prdCoverage',
  'legacyAnchor',
  'counterpartyDocRef',
];

const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'from', 'this', 'must', 'shall', 'should', 'will',
  'are', 'not', 'can', 'has', 'have', 'when', 'then', 'into', 'onto', 'each', 'all',
  'any', 'its', 'was', 'were', 'been', 'being', 'only', 'also', 'such', 'than', 'over',
  'under', 'per', 'via', 'may', 'but', 'our', 'their', 'they', 'them', 'you', 'your',
]);

function uniqueSorted(items) {
  return [...new Set(items.filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function pct(part, total) {
  if (total <= 0) return 100;
  return Number(((part / total) * 100).toFixed(2));
}

function indexApplicationBehaviors(behaviors) {
  const byTarget = new Map();
  const policies = [];
  for (const beh of behaviors) {
    if (beh.layer !== 'application') continue;
    byTarget.set(beh.target, beh);
    const triggerEvents = [];
    const dispatchedCommands = [];
    for (const rule of beh.rules) {
      if (rule.triggerKind === 'event' && (rule.when || rule.command)) {
        triggerEvents.push(rule.when || rule.command);
      }
      for (const act of rule.actions) {
        if (act.kind === 'dispatch' && act.target) dispatchedCommands.push(act.target);
      }
    }
    if (triggerEvents.length > 0) {
      policies.push({
        name: beh.target,
        triggerEvents: uniqueSorted(triggerEvents),
        dispatchedCommands: uniqueSorted(dispatchedCommands),
      });
    }
  }
  return { byTarget, policies };
}

function indexFoldTargetsByEvent(eventFolds) {
  const map = new Map();
  for (const ef of eventFolds) {
    const key = `${ef.aggregate}.${ef.event}`;
    const fields = [];
    for (const a of ef.assignments) {
      const segs = a.target?.segments;
      if (!segs || segs.length === 0) continue;
      fields.push(segs.length > 1 && segs[0] === 'state' ? segs[1] : segs[0]);
    }
    map.set(key, uniqueSorted(fields));
  }
  return map;
}

function collectRuleRejectsAndEmits(rule, rejectCodes, emittedEvents) {
  for (const act of rule.actions) {
    if (act.kind === 'reject' && act.code) rejectCodes.push(act.code);
    if (act.kind === 'emit' && act.modality === 'SHALL' && act.event) emittedEvents.push(act.event);
  }
}

function extractCommandSummary(aggName, cmdName, behaviors, foldTargetsByEvent) {
  let ruleCount = 0;
  const rejectCodes = [];
  const emittedEvents = [];
  for (const beh of behaviors) {
    if (beh.layer !== 'domain') continue;
    if (String(beh.target).split('.')[0] !== aggName) continue;
    for (const rule of beh.rules) {
      const ruleCmd = rule.command || String(beh.target).split('.')[1];
      if (ruleCmd !== cmdName) continue;
      ruleCount += 1;
      collectRuleRejectsAndEmits(rule, rejectCodes, emittedEvents);
    }
  }
  const uniqueEvents = uniqueSorted(emittedEvents);
  const postUpdatedFields = uniqueSorted(
    uniqueEvents.flatMap(ev => foldTargetsByEvent.get(`${aggName}.${ev}`) ?? []),
  );
  return {
    command: cmdName,
    implemented: ruleCount > 0,
    ruleCount,
    rejectCodes: uniqueSorted(rejectCodes),
    emittedEvents: uniqueEvents,
    postUpdatedFields,
  };
}

function collectAggregateInvariants(aggName, behaviors) {
  const invariants = [];
  for (const beh of behaviors) {
    if (beh.layer !== 'domain') continue;
    if (String(beh.target).split('.')[0] !== aggName) continue;
    for (const ax of beh.axioms ?? []) {
      if (ax.kind === 'invariant') invariants.push(ax.name || ax.id || 'invariant');
    }
  }
  return uniqueSorted(invariants);
}

function buildDomainCapabilities(aggregates, behaviors, eventFolds) {
  const foldTargets = indexFoldTargetsByEvent(eventFolds);
  return aggregates.map(agg => ({
    aggregate: agg.name,
    stateFields: (agg.stateFields ?? []).map(sf => ({
      name: sf.name,
      type: sf.type || 'unknown',
      ...(sf.enumValues?.length ? { enumValues: sf.enumValues } : {}),
    })),
    commands: (agg.commands ?? []).map(cmd => extractCommandSummary(agg.name, cmd.name, behaviors, foldTargets)),
    invariants: collectAggregateInvariants(agg.name, behaviors),
  }));
}

function classifyStoryImplementation(story, implemented) {
  if (story.status === 'deferred') return 'deferred';
  if (implemented) return 'implemented';
  return story.waiveBehavior ? 'waived' : 'narrative-only';
}

function buildBlindStories(stories, appBehByTarget, storyRoutes) {
  const routesByStory = new Map();
  for (const r of storyRoutes) {
    if (!routesByStory.has(r.storyName)) routesByStory.set(r.storyName, []);
    routesByStory.get(r.storyName).push({
      method: r.method,
      path: r.path,
      operation: r.operation,
      authzMode: r.authz?.mode ?? 'undeclared',
      allowedRoles: r.authz?.allowedRoles ?? [],
    });
  }
  return stories.map(st => {
    const implemented = appBehByTarget.has(st.name);
    return {
      name: st.name,
      role: st.role ?? null,
      goal: st.goal || st.description || '',
      soThat: st.soThat || '',
      implemented,
      status: classifyStoryImplementation(st, implemented),
      routes: routesByStory.get(st.name) ?? [],
    };
  });
}

function isReadRouteForView(route, story) {
  if (route.method === 'GET') return true;
  if (story.queryPort && route.portName === story.queryPort) return true;
  return /query/iu.test(route.storyName) || /^(?:get|list|find|query|read|fetch|check|limit)/iu.test(route.opName);
}

function buildBlindReadModels(canonical, storyRoutes, stateApiRoutes) {
  const portOpMap = new Map();
  for (const port of canonical.structures?.ports ?? []) {
    for (const op of port.operations ?? []) portOpMap.set(`${port.name}.${op.name}`, op);
  }
  const storiesByView = new Map();
  for (const st of canonical.structures?.stories ?? []) {
    for (const v of st.views ?? []) {
      if (!storiesByView.has(v)) storiesByView.set(v, []);
      storiesByView.get(v).push(st);
    }
  }
  const routesByStory = new Map();
  for (const r of storyRoutes) {
    if (!routesByStory.has(r.storyName)) routesByStory.set(r.storyName, []);
    routesByStory.get(r.storyName).push(r);
  }
  const stateApiByAgg = new Map(stateApiRoutes.map(r => [r.aggregate, `${r.method} ${r.path}`]));

  return (canonical.structures?.readModels ?? []).map(rm => {
    const routes = collectBlindReadModelRoutes(rm, { storyRoutes, portOpMap, storiesByView, routesByStory });
    return {
      name: rm.name,
      sourceAggregate: rm.sourceAggregate ?? null,
      visibleTo: uniqueSorted(rm.visibleTo ?? []),
      rowScope: rm.rowScope ?? null,
      fields: (rm.fields ?? []).map(f => ({ name: f.name, type: f.type || 'unknown' })),
      hasHttpRoute: routes.length > 0,
      httpRoutes: routes,
      stateApiRoute: rm.sourceAggregate ? (stateApiByAgg.get(rm.sourceAggregate) ?? null) : null,
    };
  });
}

function collectBlindReadModelRoutes(rm, ctx) {
  const found = new Set();
  for (const r of ctx.storyRoutes) {
    const op = ctx.portOpMap.get(r.operation);
    if (op?.returns === rm.name || op?.returnsResolvedType?.typeName === rm.name) {
      found.add(`${r.method} ${r.path}`);
    }
  }
  for (const st of ctx.storiesByView.get(rm.name) ?? []) {
    for (const r of ctx.routesByStory.get(st.name) ?? []) {
      if (isReadRouteForView(r, st)) found.add(`${r.method} ${r.path}`);
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}

function buildComplianceSummary(compliance) {
  if (!compliance) return null;
  return {
    industry: compliance.industry ?? null,
    jurisdictions: uniqueSorted(compliance.jurisdictions ?? []),
    dataResidency: compliance.dataResidency ?? null,
    erasureRequired: Boolean(compliance.erasureRequired),
    piiStrategy: compliance.piiStrategy ?? null,
    retentionPolicy: compliance.retentionPolicy ?? null,
    obligationsCount: (compliance.obligations ?? []).length,
  };
}

function verifyNoPrdLeakage(payload) {
  const serialized = JSON.stringify(payload);
  const foundLeaks = FORBIDDEN_LEAK_KEYS.filter(k => serialized.includes(`"${k}"`));
  return {
    passed: foundLeaks.length === 0,
    strippedFields: [...FORBIDDEN_LEAK_KEYS],
    leakedKeys: foundLeaks,
  };
}

export function buildBlindBackTranslationPacketV2(canonical) {
  const model = canonical ?? {};
  const structures = model.structures ?? {};
  const behaviors = model.behaviors ?? [];
  const eventFolds = model.eventFolds ?? [];
  const storyRoutes = deriveStoryHttpRoutes(model);
  const stateApiRoutes = deriveStateApiRoutes(model);
  const { byTarget: appBehByTarget, policies } = indexApplicationBehaviors(behaviors);

  const roles = (structures.roles ?? []).map(r => ({
    name: r.name,
    kind: r.kind || 'human',
    description: r.description || '',
  }));
  const journeys = (structures.journeys ?? []).map(j => ({
    id: j.id || j.name,
    name: j.name || j.id,
    persona: j.persona ?? null,
    goal: j.goal || '',
    stages: (j.stages ?? []).map(st => ({ name: st.name, stories: st.stories ?? [] })),
  }));
  const stories = buildBlindStories(structures.stories ?? [], appBehByTarget, storyRoutes);
  const domainCapabilities = buildDomainCapabilities(structures.aggregates ?? [], behaviors, eventFolds);
  const readModels = buildBlindReadModels(model, storyRoutes, stateApiRoutes);
  const pipelines = (structures.pipelines ?? []).map(pl => ({
    name: pl.name || pl.id,
    steps: (pl.steps ?? []).map(s => ({ id: s.id, command: s.command || s.invokeSaga || '' })),
  }));
  const sagas = (structures.sagas ?? []).map(s => ({ name: s.name || s.id, triggerEvent: s.triggerEvent ?? null }));
  const externalDependencies = (structures.externContracts ?? []).map(ec => ({
    name: ec.name,
    ownerPort: ec.ownerPort ?? null,
    transport: ec.protocol?.transport ?? 'unspecified',
    verificationTier: ec.protocol?.verification?.tier ?? 'unverified',
    verified: Boolean(ec.protocol?.verification && ec.protocol.verification.tier !== 'unverified'),
  }));
  const compliance = buildComplianceSummary(structures.compliance);
  const exclusionsAndOpenItems = {
    unimplementedCommands: domainCapabilities.flatMap(d => d.commands.filter(c => !c.implemented).map(c => `${d.aggregate}.${c.command}`)),
    unimplementedStories: stories.filter(s => !s.implemented).map(s => `${s.name} (${s.status})`),
    unexposedReadModels: readModels.filter(rm => !rm.hasHttpRoute).map(rm => rm.name),
    openHotspots: (structures.eventFlow?.hotspots ?? [])
      .filter(h => h.status === 'open')
      .map(h => ({ id: h.id, blocking: Boolean(h.blocking) })),
  };

  const body = {
    schemaVersion: 'co-arising.back-translation-packet/v1',
    readOnly: true,
    meta: {
      system: model.system ?? 'unknown',
      subdomain: model.subdomain ?? null,
      context: model.context ?? 'core',
      canonicalSha256: model.canonicalSha256 ?? null,
    },
    roles,
    journeys,
    stories,
    domainCapabilities,
    readModels,
    automations: { policies, pipelines, sagas },
    externalDependencies,
    compliance,
    exclusionsAndOpenItems,
  };
  return { ...body, leakCheck: verifyNoPrdLeakage(body) };
}

function cleanMarkdownLine(raw) {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/[*_`~]/gu, '')
    .replace(/^\s*(?:[-*+]|\d+[.)]|>)\s+/u, '')
    .replace(/^\|\s*|\s*\|$/gu, '')
    .replace(/\s*\|\s*/gu, ' — ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function splitSentenceClauses(cleaned) {
  const parts = cleaned
    .split(/(?<=[。！？；;])|(?<=[.!?])\s+/u)
    .map(s => s.trim())
    .filter(s => s.length >= 6);
  if (parts.length > 0) return parts;
  return cleaned.length >= 6 ? [cleaned] : [];
}

export function extractPrdClauses(markdownText) {
  const lines = String(markdownText ?? '').split(/\r?\n/u);
  const clauses = [];
  let inFence = false;
  let section = 'Document';
  let seq = 1;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed || trimmed.startsWith('<!--')) continue;
    if (/^[-*_]{3,}$/u.test(trimmed) || /^\|(?:\s*:?-{2,}:?\s*\|)+$/u.test(trimmed)) continue;
    if (trimmed.startsWith('|') && /^\|(?:\s*:?-{2,}:?\s*\|)+$/u.test((lines[i + 1] ?? '').trim())) continue;
    const heading = trimmed.match(/^#{1,6}\s+(.+)$/u);
    if (heading) {
      section = cleanMarkdownLine(heading[1]);
      continue;
    }
    const cleaned = cleanMarkdownLine(trimmed);
    for (const text of splitSentenceClauses(cleaned)) {
      const id = `PRD-C${String(seq).padStart(3, '0')}`;
      seq += 1;
      clauses.push({ id, line: i + 1, section, text });
    }
  }
  return clauses;
}

export function tokenizeBilingual(text) {
  const tokens = new Set();
  const normalized = String(text ?? '').replace(/([a-z0-9])([A-Z])/gu, '$1 $2');
  for (const m of normalized.matchAll(/[A-Za-z0-9]{2,}/gu)) {
    const w = m[0].toLowerCase();
    if (!EN_STOPWORDS.has(w)) tokens.add(w);
  }
  for (const m of normalized.matchAll(/[\u4e00-\u9fff]+/gu)) {
    const run = m[0];
    if (run.length === 1) {
      tokens.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
    }
  }
  return tokens;
}

function findBestBlindMatch(clauseTokens, blindEntries) {
  let best = { line: null, excerpt: '', score: 0 };
  for (const entry of blindEntries) {
    if (entry.tokens.size === 0) continue;
    let hits = 0;
    for (const t of clauseTokens) {
      if (entry.tokens.has(t)) hits += 1;
    }
    const score = hits / clauseTokens.size;
    if (score > best.score) {
      best = { line: entry.line, excerpt: entry.text.slice(0, 120), score: Number(score.toFixed(3)) };
    }
  }
  return best;
}

function classifyClauseOverlap(overlapRatio) {
  if (overlapRatio >= 0.45) return 'likely-covered';
  if (overlapRatio >= 0.2) return 'needs-review';
  return 'candidate-missing';
}

export function diffOriginalPrdAgainstBlindV2({
  originalPrdText,
  blindPrdText,
  prdFile = null,
  blindFile = null,
}) {
  const prdClauses = extractPrdClauses(originalPrdText);
  const blindClauses = extractPrdClauses(blindPrdText);
  const blindVocab = tokenizeBilingual(blindPrdText);
  const blindEntries = blindClauses.map(c => ({ ...c, tokens: tokenizeBilingual(c.text) }));

  const evaluated = prdClauses.map(c => {
    const tokens = tokenizeBilingual(c.text);
    let matchedCount = 0;
    for (const t of tokens) {
      if (blindVocab.has(t)) matchedCount += 1;
    }
    const overlapRatio = tokens.size === 0 ? 1 : Number((matchedCount / tokens.size).toFixed(3));
    const status = classifyClauseOverlap(overlapRatio);
    const bestMatch = findBestBlindMatch(tokens, blindEntries);
    return {
      id: c.id,
      line: c.line,
      section: c.section,
      text: c.text,
      tokenCount: tokens.size,
      matchedTokens: matchedCount,
      overlapRatio,
      status,
      bestMatchLine: bestMatch.line,
      bestMatchExcerpt: bestMatch.excerpt,
      bestMatchScore: bestMatch.score,
    };
  });

  const likelyCovered = evaluated.filter(c => c.status === 'likely-covered');
  const needsReview = evaluated.filter(c => c.status === 'needs-review');
  const candidateMissing = evaluated.filter(c => c.status === 'candidate-missing');

  return {
    schemaVersion: 'co-arising.back-translation-delta/v1',
    readOnly: true,
    prdFile,
    blindFile,
    summary: {
      totalClauses: evaluated.length,
      likelyCovered: likelyCovered.length,
      needsReview: needsReview.length,
      candidateMissing: candidateMissing.length,
      coveragePct: pct(likelyCovered.length, evaluated.length),
    },
    clauses: evaluated,
    candidateMissingClauses: candidateMissing,
    needsReviewClauses: needsReview,
  };
}
