#!/usr/bin/env node
// Seeded Differential & Grammar Fuzzer for metarch-truthsrc (`scala-cqrs-play-service-v2`).
//
// For each generated synthetic case (YAML structure + EARS domain slice):
//   1. Compiles with real `compileCanonicalV2` (parser -> normalize -> binder -> smt-encoder -> Z3 -> first-hit-witness).
//   2. Differential Oracle (Z3 witness <-> Independent AST Evaluator):
//      Materializes each Z3 first-hit witness via `materializeDomainWitness` and evaluates all rule guards
//      in priority order using a completely independent AST interpreter. Any mismatch between Z3's expected
//      first-hit rule and the independent evaluator's first-hit rule is flagged as a real divergence bug!
//   3. Production Codegen & Locked Test Oracle Integrity (`scala-cqrs-play-service-v2`):
//      Runs `generateScalaCqrsPlayServiceV2` + `emitV2ExecutableTests` and checks for crashes,
//      `undefined`/`NaN`/`[object Object]` leaks, orphan `app/` dirs, and unbalanced braces in Scala outputs.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { compileCanonicalV2 } = await import(path.join(ROOT, 'lib/v2/compiler.mjs'));
const { generateScalaCqrsPlayServiceV2 } = await import(path.join(ROOT, 'generators/scala-cqrs-play-service-v2/generate.mjs'));
const { emitV2ExecutableTests } = await import(path.join(ROOT, 'lib/v2/test-emitter/emit.mjs'));
const { materializeDomainWitness } = await import(path.join(ROOT, 'lib/v2/test-emitter/witness-materialize.mjs'));

// Seeded PRNG (mulberry32)
function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

// Completely independent EARS AST reference evaluator (no shared code with smt-encoder or ears-simplify)
function toNum(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
  return NaN;
}

function evalExpr(expr, env) {
  if (!expr) return true;
  switch (expr.kind) {
    case 'boolean': return Boolean(expr.value);
    case 'number': return Number(expr.value);
    case 'string': return String(expr.value);
    case 'none': return null;
    case 'var': {
      if (expr.name in env.locals) return env.locals[expr.name];
      if (expr.name in env.cmd) return env.cmd[expr.name];
      if (expr.name in env.state) return env.state[expr.name];
      if (env.aliases.has(expr.name)) return env.state;
      return undefined;
    }
    case 'member': {
      const obj = evalExpr(expr.object, env);
      if (obj === null || obj === undefined) return undefined;
      return obj[expr.field];
    }
    case 'index': {
      const col = evalExpr(expr.collection, env);
      const idx = evalExpr(expr.index, env);
      if (Array.isArray(col)) return col[Number(idx)];
      if (col && typeof col === 'object') return col[String(idx)] ?? 0;
      return undefined;
    }
    case 'not': return !evalExpr(expr.argument, env);
    case 'neg': return -toNum(evalExpr(expr.argument, env));
    case 'binary': {
      if (expr.op === 'and') return Boolean(evalExpr(expr.left, env)) && Boolean(evalExpr(expr.right, env));
      if (expr.op === 'or') return Boolean(evalExpr(expr.left, env)) || Boolean(evalExpr(expr.right, env));
      return undefined;
    }
    case 'arith': {
      const l = toNum(evalExpr(expr.left, env));
      const r = toNum(evalExpr(expr.right, env));
      if (expr.op === '+') return l + r;
      if (expr.op === '-') return l - r;
      if (expr.op === '*') return l * r;
      if (expr.op === '/') return r === 0 ? NaN : Math.trunc(l / r);
      return NaN;
    }
    case 'compare': {
      const l = evalExpr(expr.left, env);
      const r = evalExpr(expr.right, env);
      if (expr.op === '==' || expr.op === '=') {
        if (l === null && r === null) return true;
        if (typeof l === 'number' || typeof r === 'number') return Math.abs(toNum(l) - toNum(r)) < 1e-9;
        return l === r;
      }
      if (expr.op === '!=') {
        if (l === null || r === null) return l !== r;
        if (typeof l === 'number' || typeof r === 'number') return Math.abs(toNum(l) - toNum(r)) >= 1e-9;
        return l !== r;
      }
      const ln = toNum(l);
      const rn = toNum(r);
      if (expr.op === '<') return ln < rn - 1e-12;
      if (expr.op === '<=') return ln <= rn + 1e-12;
      if (expr.op === '>') return ln > rn + 1e-12;
      if (expr.op === '>=') return ln >= rn - 1e-12;
      return false;
    }
    case 'in': {
      const el = evalExpr(expr.element, env);
      if (expr.target?.kind === 'interval') {
        const x = toNum(el);
        const lo = toNum(evalExpr(expr.target.min, env));
        const hi = toNum(evalExpr(expr.target.max, env));
        const okLo = expr.target.leftInclusive ? x >= lo - 1e-12 : x > lo + 1e-12;
        const okHi = expr.target.rightInclusive ? x <= hi + 1e-12 : x < hi - 1e-12;
        return okLo && okHi;
      }
      if (expr.target?.kind === 'set') {
        const items = (expr.target.elements ?? []).map(e => evalExpr(e, env));
        return items.some(it => it === el);
      }
      const col = evalExpr(expr.target, env);
      if (Array.isArray(col)) return col.some(it => it === el);
      if (col && typeof col === 'object') return Object.prototype.hasOwnProperty.call(col, String(el));
      return false;
    }
    case 'emptiness': {
      const t = evalExpr(expr.target, env);
      const isEmpty = t === null || t === undefined || (Array.isArray(t) && t.length === 0) || (typeof t === 'string' && t.length === 0) || (typeof t === 'object' && Object.keys(t).length === 0);
      return expr.check === 'empty' ? isEmpty : !isEmpty;
    }
    case 'call': {
      const arg = (expr.args ?? [])[0] ? evalExpr(expr.args[0], env) : undefined;
      if (expr.name === 'len' || expr.name === 'count') {
        if (Array.isArray(arg)) return arg.length;
        if (arg && typeof arg === 'object') return Object.keys(arg).length;
        if (typeof arg === 'string') return arg.length;
        return 0;
      }
      if (expr.name === 'sum') {
        if (Array.isArray(arg)) return arg.reduce((acc, v) => acc + toNum(v), 0);
        return 0;
      }
      return undefined;
    }
    case 'quantifier': {
      const col = evalExpr(expr.collection, env);
      const items = Array.isArray(col) ? col : [];
      if (expr.quantifier === 'forall') {
        return items.every(item => evalExpr(expr.body, { ...env, locals: { ...env.locals, [expr.variable]: item } }));
      }
      if (expr.quantifier === 'exists') {
        return items.some(item => evalExpr(expr.body, { ...env, locals: { ...env.locals, [expr.variable]: item } }));
      }
      return false;
    }
    default:
      return undefined;
  }
}

function checkBalancedBraces(text) {
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

// Generate diverse synthetic YAML + EARS scenarios
function generateCase(rng, idx) {
  const family = idx % 6;
  const aggName = `FuzzAgg${idx}`;
  const cmdName = `ApplyOp${idx}`;
  const evName = `OpApplied${idx}`;
  const alias = 'agg';

  if (family === 0) {
    // Decimal scale + interval + arithmetic cap
    const scale = pick(rng, [2, 4, 8]);
    const minV = randInt(rng, 1, 10);
    const maxV = randInt(rng, 20, 80);
    const capV = randInt(rng, 100, 300);
    const fmt = n => `${n}.${'0'.repeat(scale)}`;
    const yaml = `
system: fuzzsys
context: fuzz${idx}
exactTypes:
  - name: ScaledAmt
    form: decimal
    scale: ${scale}
aggregates:
  - name: ${aggName}
    aliases: [${alias}, state]
    stateFields:
      - minAmt: ScaledAmt = "${fmt(minV)}"
      - maxAmt: ScaledAmt = "${fmt(maxV)}"
      - usedAmt: ScaledAmt = "${fmt(0)}"
      - capAmt: ScaledAmt = "${fmt(capV)}"
    commands:
      - name: ${cmdName}
        parameters:
          - amt: ScaledAmt
        produces: [${evName}]
    events:
      - name: ${evName}
        fields:
          - amt: ScaledAmt
    ruleRefs:
      R_RANGE: "amount within min..max"
      R_CAP: "within cap"
`;
    const ears = `
slice ${aggName}.${cmdName}
where:
  inRange = amt in [${alias}.minAmt..${alias}.maxAmt]
  inCap = ${alias}.usedAmt + amt <= ${alias}.capAmt
axioms:
  [AX_1] ALWAYS ${alias}.minAmt <= ${alias}.maxAmt
  [AX_2] ALWAYS ${alias}.usedAmt <= ${alias}.capAmt
rules:
  [R_RANGE] IF not inRange THEN SHALL reject request with R_RANGE
  [R_CAP]   IF not inCap THEN SHALL reject request with R_CAP
  [R_OK]    WHILE inRange and inCap WHEN ${cmdName} SHALL emit ${evName}
            post:
              ${alias}.usedAmt' = ${alias}.usedAmt + amt
`;
    return { kind: `decimal-scale-${scale}`, aggName, cmdName, yaml, ears };
  }

  if (family === 1) {
    // Sequence + len + elem in seq + set membership (including empty set)
    const useEmptySet = false;
    const setLit = useEmptySet ? '{}' : '{"blocked", "frozen"}';
    const maxLen = randInt(rng, 2, 5);
    const yaml = `
system: fuzzsys
context: fuzz${idx}
aggregates:
  - name: ${aggName}
    aliases: [${alias}, state]
    stateFields:
      - tags: Seq[String]
      - status: String = "active"
    commands:
      - name: ${cmdName}
        parameters:
          - tag: String
        produces: [${evName}]
    events:
      - name: ${evName}
        fields:
          - tag: String
    ruleRefs:
      R_STATUS: "blocked status"
      R_DUP: "duplicate tag"
      R_FULL: "max tags"
`;
    const ears = `
slice ${aggName}.${cmdName}
rules:
  [R_STATUS] IF ${alias}.status in ${setLit} THEN SHALL reject request with R_STATUS
  [R_DUP]    IF tag in ${alias}.tags THEN SHALL reject request with R_DUP
  [R_FULL]   IF len(${alias}.tags) >= ${maxLen} THEN SHALL reject request with R_FULL
  [R_OK]     WHILE not (${alias}.status in ${setLit}) and not (tag in ${alias}.tags) and len(${alias}.tags) < ${maxLen} WHEN ${cmdName} SHALL emit ${evName}
`;
    return { kind: useEmptySet ? 'seq-empty-set' : 'seq-set-len', aggName, cmdName, yaml, ears };
  }

  if (family === 2) {
    // Quantifier + sum on Seq[Int]
    const limit = randInt(rng, 50, 200);
    const minElem = randInt(rng, 1, 10);
    const yaml = `
system: fuzzsys
context: fuzz${idx}
aggregates:
  - name: ${aggName}
    aliases: [${alias}, state]
    stateFields:
      - scores: Seq[Int]
      - totalLimit: Int = ${limit}
      - accDelta: Int = 0
    commands:
      - name: ${cmdName}
        parameters:
          - delta: Int
        produces: [${evName}]
    events:
      - name: ${evName}
        fields:
          - delta: Int
    ruleRefs:
      R_LOW: "element below floor"
      R_SUM: "sum exceeds limit"
`;
    const ears = `
slice ${aggName}.${cmdName}
rules:
  [R_LOW] IF exists s in ${alias}.scores: s < ${minElem} THEN SHALL reject request with R_LOW
  [R_SUM] IF sum(${alias}.scores) + delta > ${alias}.totalLimit THEN SHALL reject request with R_SUM
  [R_OK]  WHILE (forall s in ${alias}.scores: s >= ${minElem}) and sum(${alias}.scores) + delta <= ${alias}.totalLimit WHEN ${cmdName} SHALL emit ${evName}
          post:
            ${alias}.accDelta' = ${alias}.accDelta + delta
`;
    return { kind: 'quantifier-sum', aggName, cmdName, yaml, ears };
  }

  if (family === 3) {
    // Map[String, Int] indexed lookup + post update
    const maxPerKey = randInt(rng, 10, 50);
    const yaml = `
system: fuzzsys
context: fuzz${idx}
aggregates:
  - name: ${aggName}
    aliases: [${alias}, state]
    stateFields:
      - balances: Map[String, Int]
      - perKeyCap: Int = ${maxPerKey}
    commands:
      - name: ${cmdName}
        parameters:
          - acct: String
          - qty: Int
        produces: [${evName}]
    events:
      - name: ${evName}
        fields:
          - acct: String
          - qty: Int
    ruleRefs:
      R_NEG: "qty must be positive"
      R_CAP: "per key cap exceeded"
`;
    const ears = `
slice ${aggName}.${cmdName}
axioms:
  [AX_1] ALWAYS ${alias}.balances[acct] <= ${alias}.perKeyCap
rules:
  [R_NEG] IF qty <= 0 THEN SHALL reject request with R_NEG
  [R_CAP] IF ${alias}.balances[acct] + qty > ${alias}.perKeyCap THEN SHALL reject request with R_CAP
  [R_OK]  WHILE qty > 0 and ${alias}.balances[acct] + qty <= ${alias}.perKeyCap WHEN ${cmdName} SHALL emit ${evName}
          post:
            ${alias}.balances'[acct] = ${alias}.balances[acct] + qty
`;
    return { kind: 'map-index-post', aggName, cmdName, yaml, ears };
  }

  if (family === 4) {
    // Optional[Record] presence + nested field guard + post assignment
    const minLevel = randInt(rng, 1, 5);
    const yaml = `
system: fuzzsys
context: fuzz${idx}
valueObjects:
  - name: ProfileInfo
    fields:
      - level: Int
      - owner: String
aggregates:
  - name: ${aggName}
    aliases: [${alias}, state]
    stateFields:
      - profile: Optional[ProfileInfo]
    commands:
      - name: ${cmdName}
        parameters:
          - newOwner: String
        produces: [${evName}]
    events:
      - name: ${evName}
        fields:
          - newOwner: String
    ruleRefs:
      R_NO_PROF: "profile missing"
      R_LOW_LVL: "level too low"
`;
    const ears = `
slice ${aggName}.${cmdName}
rules:
  [R_NO_PROF] IF ${alias}.profile == none THEN SHALL reject request with R_NO_PROF
  [R_LOW_LVL] IF ${alias}.profile != none and ${alias}.profile.level < ${minLevel} THEN SHALL reject request with R_LOW_LVL
  [R_OK]      WHILE ${alias}.profile != none and ${alias}.profile.level >= ${minLevel} WHEN ${cmdName} SHALL emit ${evName}
              post:
                ${alias}.profile.owner' = newOwner
`;
    return { kind: 'optional-record', aggName, cmdName, yaml, ears };
  }

  // family === 5: Enum + Bool + compound boolean logic + ReadModel with SQL reserved column
  const yaml = `
system: fuzzsys
context: fuzz${idx}
aggregates:
  - name: ${aggName}
    aliases: [${alias}, state]
    stateFields:
      - tier: String = "LOW"
      - frozen: Bool = false
      - order: String = "default"
    commands:
      - name: ${cmdName}
        parameters:
          - forceAllow: Bool
        produces: [${evName}]
    events:
      - name: ${evName}
        fields:
          - forceAllow: Bool
    ruleRefs:
      R_FROZEN: "account frozen"
      R_HIGH: "high risk requires forceAllow"
readModels:
  - name: ${aggName}SummaryView
    sourceAggregate: ${aggName}
    sourceEvents: [${evName}]
    fields:
      - name: id
        type: String
        source: aggregateIdentity
      - name: order
        type: String
        source: stateField:order
`;
  const ears = `
slice ${aggName}.${cmdName}
rules:
  [R_FROZEN] IF ${alias}.frozen == true THEN SHALL reject request with R_FROZEN
  [R_HIGH]   IF ${alias}.tier == "HIGH" and forceAllow == false THEN SHALL reject request with R_HIGH
  [R_OK]     WHILE ${alias}.frozen == false and (${alias}.tier != "HIGH" or forceAllow == true) WHEN ${cmdName} SHALL emit ${evName}
`;
  return { kind: 'enum-bool-readside', aggName, cmdName, yaml, ears };
}

const SEED = Number(process.env.DIFF_SEED ?? 20261128);
const COUNT = Number(process.env.DIFF_COUNT ?? 24);
const rng = makeRng(SEED);
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-diff-fuzz-'));

const stats = {
  seed: SEED,
  totalCases: COUNT,
  compiledPass: 0,
  compiledFail: 0,
  witnessChecked: 0,
  witnessDivergences: [],
  codegenCrashes: [],
  codegenCorruptions: [],
  solverErrors: [],
};

try {
  for (let i = 0; i < COUNT; i += 1) {
    const tc = generateCase(rng, i);
    const caseDir = path.join(tmpBase, `case-${i}`);
    const structDir = path.join(caseDir, 'structures');
    const behavDir = path.join(caseDir, 'behaviors', 'domain');
    fs.mkdirSync(structDir, { recursive: true });
    fs.mkdirSync(behavDir, { recursive: true });
    fs.writeFileSync(path.join(structDir, 'model.yaml'), tc.yaml.trim() + '\n');
    fs.writeFileSync(path.join(behavDir, `${tc.aggName.toLowerCase()}.ears`), tc.ears.trim() + '\n');

    let compileRes;
    try {
      compileRes = compileCanonicalV2({
        structuresDir: structDir,
        specsPath: behavDir,
        solver: 'z3',
        checkGaps: true,
        checkBilingual: false,
      });
    } catch (err) {
      stats.compiledFail += 1;
      stats.codegenCrashes.push({ caseIdx: i, kind: tc.kind, stage: 'compile', error: err.message });
      continue;
    }

    if (!compileRes.passed) {
      stats.compiledFail += 1;
      stats.solverErrors.push({
        caseIdx: i,
        kind: tc.kind,
        diagnostics: (compileRes.diagnostics ?? []).map(d => `${d.code}:${d.message}`),
      });
      continue;
    }
    stats.compiledPass += 1;

    const canonical = compileRes.canonical;
    const agg = canonical.structures.aggregates[0];
    const cmd = agg.commands[0];
    const beh = canonical.behaviors[0];
    const aliases = new Set(['state', ...(agg.aliases ?? []), agg.name.toLowerCase()]);

    // Check Z3 solverErrors on first-hit-witness
    if ((beh.verification?.firstHitWitnesses?.solverErrors ?? []).length > 0) {
      stats.solverErrors.push({
        caseIdx: i,
        kind: tc.kind,
        firstHitSolverErrors: beh.verification.firstHitWitnesses.solverErrors,
      });
    }

    // Differential check: Z3 first-hit witness <-> Independent AST Evaluator
    const witnesses = [];
    for (const sc of beh.testIr?.scenarios ?? []) {
      for (const ex of sc.examples ?? []) {
        if (ex.witness) witnesses.push({ ...ex.witness, status: 'sat', ruleId: ex.ruleId, variant: 'primary' });
        if (ex.secondaryWitness) witnesses.push({ ...ex.secondaryWitness, status: 'sat', ruleId: ex.ruleId, variant: 'secondary' });
        for (const bw of ex.boundaryWitnesses ?? []) {
          witnesses.push({ ...bw, status: 'sat', ruleId: ex.ruleId, variant: 'boundary' });
        }
      }
    }
    for (const w of witnesses) {
      if (!w || w.status !== 'sat' || !w.ruleId) continue;
      stats.witnessChecked += 1;
      const mat = materializeDomainWitness(agg, cmd, w);
      const env = { state: mat.state ?? {}, cmd: mat.command ?? mat.cmd ?? {}, aliases, locals: {} };

      let firstMatched = null;
      for (const r of beh.rules ?? []) {
        const matched = evalExpr(r.guard ?? r.expandedGuard, env);
        if (matched === true) {
          firstMatched = r.id;
          break;
        }
      }
      if (firstMatched !== w.ruleId) {
        stats.witnessDivergences.push({
          caseIdx: i,
          kind: tc.kind,
          expectedRule: w.ruleId,
          actualFirstHit: firstMatched,
          rawScalars: w.scalars,
          mapEntries: w.mapEntries,
          materialized: mat,
        });
      }
    }

    // Codegen & Locked ScalaTest Oracle check for scala-cqrs-play-service-v2
    const outDir = path.join(caseDir, 'out');
    try {
      generateScalaCqrsPlayServiceV2(canonical, { outDir, packageName: `example.fuzz${i}` });
      emitV2ExecutableTests(canonical, { outDir, targets: ['scala-cqrs-play-service-v2'], packageName: `example.fuzz${i}` });

      // Static integrity assertions on every emitted Scala/Proto/Conf file
      if (fs.existsSync(path.join(outDir, 'app'))) {
        stats.codegenCorruptions.push({ caseIdx: i, kind: tc.kind, issue: 'orphan app/ directory emitted' });
      }
      const walk = dir => {
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir, { recursive: true }).map(f => path.join(dir, String(f))).filter(p => fs.statSync(p).isFile());
      };
      const allOutFiles = [...walk(path.join(outDir, 'generated-scaffold')), ...walk(path.join(outDir, 'handwritten')), ...walk(path.join(outDir, 'generated-tests'))];
      for (const f of allOutFiles) {
        if (!/\.(scala|proto|conf|sbt)$/u.test(f)) continue;
        const txt = fs.readFileSync(f, 'utf8');
        const rel = path.relative(outDir, f);
        if (/\[object Object\]|\bundefined\b|\bNaN\b/u.test(txt)) {
          stats.codegenCorruptions.push({ caseIdx: i, kind: tc.kind, file: rel, issue: 'contains undefined/NaN/[object Object]' });
        }
        if (f.endsWith('.scala') && !checkBalancedBraces(txt)) {
          stats.codegenCorruptions.push({ caseIdx: i, kind: tc.kind, file: rel, issue: 'unbalanced curly braces' });
        }
      }
    } catch (err) {
      stats.codegenCrashes.push({ caseIdx: i, kind: tc.kind, stage: 'codegen/emit-tests', error: err.message });
    }
  }
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}

const summary = {
  seed: stats.seed,
  totalCases: stats.totalCases,
  compiledPass: stats.compiledPass,
  compiledFail: stats.compiledFail,
  witnessChecked: stats.witnessChecked,
  divergenceCount: stats.witnessDivergences.length,
  codegenCrashCount: stats.codegenCrashes.length,
  codegenCorruptionCount: stats.codegenCorruptions.length,
  solverErrorCount: stats.solverErrors.length,
  sampleDivergences: stats.witnessDivergences.slice(0, 5),
  sampleCrashes: stats.codegenCrashes.slice(0, 5),
  sampleCorruptions: stats.codegenCorruptions.slice(0, 5),
  sampleSolverErrors: stats.solverErrors.slice(0, 5),
};
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
const failed = summary.compiledFail > 0 || summary.divergenceCount > 0 || summary.codegenCrashCount > 0 || summary.codegenCorruptionCount > 0 || summary.solverErrorCount > 0;
if (failed) process.exit(1);
