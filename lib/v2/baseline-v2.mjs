// Brownfield Debt Ratchet Engine (`--baseline`, `--update-baseline`, `--ratchet`) for co-arising 2.0.
// Freezes pre-existing historical violations (Onion DIP, testability, coverage) by line-independent fingerprints,
// blocks any net-new violation (exit 2), and ratchets the ceiling downward as historical debt is retired.
// Security invariant: hard red lines (anti-tamper manifest lock, Z3 spec failures, live oracle failures,
// mutation gate failures) are NEVER waivable via baseline.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const DEFAULT_IGNORE_DIRS = new Set([
  '.git',
  '.idea',
  '.truthsrc',
  'node_modules',
  'target',
  'dist',
  'build',
  'generated-tests',
]);

function toPosix(p) {
  return String(p ?? '').split(sep).join('/');
}

function sha256Short(input) {
  return createHash('sha256').update(String(input)).digest('hex').slice(0, 16);
}

function walkSourceFiles(absRoot, governedRoots) {
  const found = new Set();
  for (const spec of governedRoots ?? []) {
    const startDir = resolve(absRoot, spec.root);
    if (!existsSync(startDir)) continue;
    const exts = spec.extensions ?? ['.scala', '.java', '.ts'];
    const ignores = new Set([...DEFAULT_IGNORE_DIRS, ...(spec.ignore ?? [])]);

    const walk = dir => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = join(dir, entry.name);
        const rel = toPosix(relative(absRoot, full));
        if (entry.isDirectory()) {
          if (ignores.has(entry.name) || ignores.has(rel)) continue;
          walk(full);
        } else if (entry.isFile() && exts.some(ext => entry.name.endsWith(ext))) {
          found.add(rel);
        }
      }
    };
    walk(startDir);
  }
  return [...found].sort();
}

function inferLayerFromPath(rel) {
  const lower = `/${rel.toLowerCase()}`;
  if (lower.includes('/domain/')) return 'domain';
  if (lower.includes('/application/')) return 'application';
  if (lower.includes('/interfaces/') || lower.includes('/controllers/')) return 'interfaces';
  if (lower.includes('/infrastructure/') || lower.includes('/adapters/')) return 'infrastructure';
  return null;
}

const JVM_ONION_RULES = {
  domain: [
    {
      id: 'V2_BROWNFIELD_ONION_DOMAIN_NO_OUTER',
      re: /^import\s+(?:play\.|akka\.|javax\.persistence\.|jakarta\.persistence\.|org\.springframework\.|[^\s]+\.(?:application|interfaces|infrastructure|modules)\.)/u,
      reason: 'domain must stay pure without framework or outer-layer imports',
    },
  ],
  application: [
    {
      id: 'V2_BROWNFIELD_ONION_APP_NO_OUTER',
      re: /^import\s+(?:play\.|[^\s]+\.(?:interfaces|infrastructure|modules)\.)/u,
      reason: 'application layer must not import interfaces/infrastructure/modules/play',
    },
  ],
  interfaces: [
    {
      id: 'V2_BROWNFIELD_ONION_INTERFACES_NO_INFRA',
      re: /^import\s+[^\s]+\.(?:infrastructure|modules)\./u,
      reason: 'interfaces layer must not import infrastructure/modules',
    },
  ],
  infrastructure: [
    {
      id: 'V2_BROWNFIELD_ONION_INFRA_NO_INTERFACES',
      re: /^import\s+[^\s]+\.(?:interfaces(?!\.api\.ApiAcknowledgements\b)|modules)\./u,
      reason: 'infrastructure layer must not import interfaces/modules',
    },
  ],
};

const TS_ONION_RULES = {
  domain: [
    {
      id: 'V2_BROWNFIELD_ONION_DOMAIN_NO_OUTER',
      re: /\bfrom\s+["'][^"']*(?:\/(?:application|interfaces|infrastructure|modules)\/|node:http)/u,
      reason: 'domain must stay pure without outer-layer or HTTP imports',
    },
  ],
  application: [
    {
      id: 'V2_BROWNFIELD_ONION_APP_NO_OUTER',
      re: /\bfrom\s+["'][^"']*(?:\/(?:interfaces|infrastructure|modules)\/|node:http)/u,
      reason: 'application layer must not import interfaces/infrastructure/modules/http',
    },
  ],
  interfaces: [
    {
      id: 'V2_BROWNFIELD_ONION_INTERFACES_NO_INFRA',
      re: /\bfrom\s+["'][^"']*\/(?:infrastructure|modules)\//u,
      reason: 'interfaces layer must not import infrastructure/modules',
    },
  ],
  infrastructure: [
    {
      id: 'V2_BROWNFIELD_ONION_INFRA_NO_INTERFACES',
      re: /\bfrom\s+["'][^"']*\/(?:interfaces|modules)\//u,
      reason: 'infrastructure layer must not import interfaces/modules',
    },
  ],
};

const JVM_TESTABILITY_RULES = [
  {
    id: 'V2_BROWNFIELD_WALL_CLOCK',
    re: /\b(?:System\.currentTimeMillis|System\.nanoTime|Instant\.now|LocalDateTime\.now|ZonedDateTime\.now|LocalDate\.now)\s*\(/u,
    reason: 'inject clock/timestamp via parameter or port for deterministic testing',
  },
  {
    id: 'V2_BROWNFIELD_RANDOM',
    re: /\b(?:UUID\.randomUUID|scala\.util\.Random|java\.util\.Random|Math\.random)\b/u,
    reason: 'inject deterministic ID/randomness via parameter or port',
  },
  {
    id: 'V2_BROWNFIELD_BLOCKING_AWAIT',
    re: /\bAwait\.result\s*\(/u,
    reason: 'behavioral domain/application code must not block threads with Await.result',
  },
];

const TS_TESTABILITY_RULES = [
  {
    id: 'V2_BROWNFIELD_WALL_CLOCK',
    re: /\b(?:Date\.now\s*\(|new\s+Date\s*\(\s*\))/u,
    reason: 'inject clock/timestamp via parameter or port for deterministic testing',
  },
  {
    id: 'V2_BROWNFIELD_RANDOM',
    re: /\b(?:Math\.random\s*\(|crypto\.randomUUID\s*\()/u,
    reason: 'inject deterministic ID/randomness via parameter or port',
  },
];

function selectOnionRules(layer, isTs) {
  if (!layer) return [];
  const table = isTs ? TS_ONION_RULES : JVM_ONION_RULES;
  return table[layer] ?? [];
}

function selectTestabilityRules(layer, isTs) {
  if (layer !== 'domain' && layer !== 'application') return [];
  return isTs ? TS_TESTABILITY_RULES : JVM_TESTABILITY_RULES;
}

function matchLineRules(rules, ctx, violationKind, out) {
  for (const r of rules) {
    if (r.re.test(ctx.trimmed)) {
      out.push({
        file: ctx.rel,
        line: ctx.line,
        layer: ctx.layer,
        rule: r.id,
        snippet: ctx.trimmed,
        message: `${r.id}: ${ctx.layer} file "${ctx.rel}:${ctx.line}" ${violationKind} (${r.reason})`,
      });
    }
  }
}

function scanFileStaticGates(absRoot, rel, onionViolations, testabilityViolations) {
  const layer = inferLayerFromPath(rel);
  const isTs = rel.endsWith('.ts') || rel.endsWith('.mjs') || rel.endsWith('.js');
  const onionRules = selectOnionRules(layer, isTs);
  const testRules = selectTestabilityRules(layer, isTs);
  if (onionRules.length === 0 && testRules.length === 0) return;

  const lines = readFileSync(resolve(absRoot, rel), 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    const ctx = { rel, line: i + 1, layer, trimmed };
    matchLineRules(onionRules, ctx, 'violates Onion DIP', onionViolations);
    matchLineRules(testRules, ctx, 'uses non-deterministic API', testabilityViolations);
  }
}

/**
 * Scan legacy source roots (e.g. app/, src/main/scala/, src/) for Onion DIP & behavioral testability debt.
 */
export function scanBrownfieldStaticGates(rootDir, governedRoots) {
  const absRoot = resolve(rootDir);
  const files = walkSourceFiles(absRoot, governedRoots);
  const onionViolations = [];
  const testabilityViolations = [];

  for (const rel of files) {
    scanFileStaticGates(absRoot, rel, onionViolations, testabilityViolations);
  }

  return {
    checkedFiles: files.length,
    onionCheck: {
      passed: onionViolations.length === 0,
      checkedCount: files.length,
      violations: onionViolations,
    },
    testabilityCheck: {
      passed: testabilityViolations.length === 0,
      checkedCount: files.length,
      violations: testabilityViolations,
    },
  };
}

function normalizeSnippet(raw) {
  return String(raw ?? '').replace(/\s+/gu, ' ').trim().slice(0, 160);
}

function readSourceLine(absRoot, relFile, lineNo) {
  if (!absRoot || !relFile || !Number.isInteger(lineNo) || lineNo < 1) return '';
  const abs = resolve(absRoot, relFile);
  if (!existsSync(abs)) return '';
  const lines = readFileSync(abs, 'utf8').split('\n');
  return normalizeSnippet(lines[lineNo - 1] ?? '');
}

function pushViolationDebtItems(violations, stage, defaultRule, absRoot, out) {
  for (const v of violations ?? []) {
    const file = toPosix(v.file ?? '');
    const rule = String(v.rule ?? defaultRule);
    const snippet = normalizeSnippet(v.snippet ?? readSourceLine(absRoot, file, v.line));
    out.push({
      stage,
      code: rule,
      file,
      snippet,
      message: v.message ?? `${rule} in ${file}`,
    });
  }
}

function pushCoverageDebtItems(diagnostics, absRoot, out) {
  for (const d of diagnostics ?? []) {
    const file = toPosix(d.file ?? '');
    const code = String(d.code ?? 'V2_COVERAGE_ISSUE');
    const snippet = normalizeSnippet(d.ruleId ?? (d.line ? readSourceLine(absRoot, file, d.line) : ''));
    out.push({
      stage: 'coverage',
      code,
      file,
      snippet,
      message: d.message ?? `${code} in ${file}`,
    });
  }
}

function fingerprintDebtItems(rawItems) {
  // Sort deterministically before occurrence-indexing identical snippets within the same file
  rawItems.sort((a, b) =>
    a.stage.localeCompare(b.stage)
    || a.code.localeCompare(b.code)
    || a.file.localeCompare(b.file)
    || a.snippet.localeCompare(b.snippet));

  const seenBase = new Map();
  return rawItems.map(item => {
    const baseKey = `${item.stage}|${item.code}|${item.file}|${item.snippet}`;
    const occ = (seenBase.get(baseKey) ?? 0) + 1;
    seenBase.set(baseKey, occ);
    const fingerprint = sha256Short(`${baseKey}#${occ}`);
    return {
      fingerprint,
      stage: item.stage,
      code: item.code,
      file: item.file,
      ...(item.snippet ? { snippet: item.snippet } : {}),
      message: item.message,
    };
  });
}

/**
 * Convert ratchetable violations from verify/coverage/brownfield gates into line-independent debt entries.
 */
export function collectRatchetableDebt({
  rootDir = null,
  onionViolations = [],
  testabilityViolations = [],
  coverageDiagnostics = [],
} = {}) {
  const absRoot = rootDir ? resolve(rootDir) : null;
  const rawItems = [];

  pushViolationDebtItems(onionViolations, 'onion', 'ONION_DIP', absRoot, rawItems);
  pushViolationDebtItems(testabilityViolations, 'testability', 'TESTABILITY', absRoot, rawItems);
  pushCoverageDebtItems(coverageDiagnostics, absRoot, rawItems);

  return fingerprintDebtItems(rawItems);
}

export function writeDebtBaseline(baselineFile, items, { system = null, context = null } = {}) {
  const abs = resolve(baselineFile);
  mkdirSync(dirname(abs), { recursive: true });
  const payload = {
    schemaVersion: 'co-arising.baseline/v1',
    system,
    context,
    updatedAt: new Date().toISOString(),
    totalCount: items.length,
    items: items.map(({ fingerprint, stage, code, file, snippet }) => ({
      fingerprint,
      stage,
      code,
      file,
      ...(snippet ? { snippet } : {}),
    })),
  };
  writeFileSync(abs, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return { file: abs, payload };
}

export function evaluateDebtRatchet({
  currentItems = [],
  baselineFile = null,
  updateBaselineFile = null,
  ratchet = false,
  system = null,
  context = null,
} = {}) {
  if (updateBaselineFile) {
    const { file } = writeDebtBaseline(updateBaselineFile, currentItems, { system, context });
    return {
      schemaVersion: 'co-arising.baseline-eval/v1',
      mode: 'updated',
      passed: true,
      baselineFile: file,
      baselineCount: currentItems.length,
      currentCount: currentItems.length,
      grandfatheredCount: currentItems.length,
      newDebtCount: 0,
      resolvedDebtCount: 0,
      newDebt: [],
      resolvedDebt: [],
      ratchetViolation: false,
    };
  }

  const abs = resolve(baselineFile);
  if (!existsSync(abs)) {
    throw new Error(`V2_BASELINE_NOT_FOUND: baseline file not found at "${abs}". Run check-v2 --update-baseline "${baselineFile}" first.`);
  }
  const saved = JSON.parse(readFileSync(abs, 'utf8'));
  if (saved.schemaVersion !== 'co-arising.baseline/v1' || !Array.isArray(saved.items)) {
    throw new Error(`V2_BASELINE_INVALID: "${abs}" is not a valid co-arising.baseline/v1 document`);
  }

  const savedByFp = new Map(saved.items.map(it => [it.fingerprint, it]));
  const currentByFp = new Map(currentItems.map(it => [it.fingerprint, it]));

  const grandfathered = [];
  const newDebt = [];
  for (const item of currentItems) {
    if (savedByFp.has(item.fingerprint)) grandfathered.push(item);
    else newDebt.push(item);
  }

  const resolvedDebt = [];
  for (const item of saved.items) {
    if (!currentByFp.has(item.fingerprint)) resolvedDebt.push(item);
  }

  const ratchetViolation = Boolean(ratchet && resolvedDebt.length > 0);
  const passed = newDebt.length === 0 && !ratchetViolation;

  return {
    schemaVersion: 'co-arising.baseline-eval/v1',
    mode: ratchet ? 'ratchet' : 'baseline',
    passed,
    baselineFile: abs,
    baselineCount: saved.items.length,
    currentCount: currentItems.length,
    grandfatheredCount: grandfathered.length,
    newDebtCount: newDebt.length,
    resolvedDebtCount: resolvedDebt.length,
    newDebt,
    resolvedDebt,
    ratchetViolation,
  };
}
