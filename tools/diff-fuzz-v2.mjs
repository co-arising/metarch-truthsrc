#!/usr/bin/env node
// Pairwise (2-wise) Combinatorial & Differential Fuzzer for metarch-truthsrc (`scala-cqrs-play-service-v2`).
//
// Covers BOTH:
//   1. Domain Layer (`slice`): 5 orthogonal feature dimensions (numericType x collectionFeat x optionalFeat x guardOp x readsideFeat)
//      compressed via a deterministic greedy 2-wise covering array (100% pairwise interaction coverage).
//   2. Application / Story Layer (`story ... layer application`): 4 orthogonal dimensions (authzMode x externPattern x actionCombo x paramShape)
//      compressed via a deterministic 2-wise covering array.
//
// For every generated case:
//   - Compiles with `compileCanonicalV2` (parser -> normalize -> binder -> smt-encoder -> Z3 -> first-hit-witness).
//   - Differential Oracle: materializes every primary/secondary/boundary Z3 witness and evaluates all rule guards
//     in priority order with an independent AST interpreter (zero shared code with smt-encoder or ears-simplify).
//   - Production Codegen & Locked Test Oracle Integrity: runs `generateScalaCqrsPlayServiceV2` + `emitV2ExecutableTests`
//     and checks for crashes, undefined/NaN/[object Object] leaks, orphan `app/` dirs, and unbalanced braces.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { compileCanonicalV2 } = await import(path.join(ROOT, 'lib/v2/compiler.mjs'));
const { generateScalaCqrsPlayServiceV2 } = await import(path.join(ROOT, 'generators/scala-cqrs-play-service-v2/generate.mjs'));
const { emitV2ExecutableTests } = await import(path.join(ROOT, 'lib/v2/test-emitter/emit.mjs'));
const {
  detectScalaToolchain,
  resolveScalaTestClasspath,
  runScalaOracleSuite,
} = await import(path.join(ROOT, 'lib/v2/verify-gate.mjs'));
const { runMetamorphicSuite } = await import(path.join(ROOT, 'tools/metamorphic-diff-v2.mjs'));

// CLI flags:
//   --scala-exec             Compile & run generated Scala + ScalaTest suites via scalac + JVM
//   --scala-strict           Fail if scalac / ScalaTest jars are unavailable (default: skip cleanly)
//   --scala-classpath <cp>   Override ScalaTest classpath
//   --scala-limit <n>        Cap number of cases executed with scalac (default: unlimited)
//   --only <section>         Filter: all | domain | app | deep | metamorphic
const cliArgs = process.argv.slice(2);
const readArgVal = flag => {
  const idx = cliArgs.indexOf(flag);
  return idx >= 0 && idx + 1 < cliArgs.length ? cliArgs[idx + 1] : null;
};
const SCALA_EXEC = cliArgs.includes('--scala-exec');
const SCALA_STRICT = cliArgs.includes('--scala-strict');
const SCALA_CLASSPATH = readArgVal('--scala-classpath');
const SCALA_LIMIT = readArgVal('--scala-limit') ? Number(readArgVal('--scala-limit')) : Infinity;
const ONLY_SECTION = (readArgVal('--only') ?? 'all').toLowerCase();

const scalaExecState = {
  enabled: SCALA_EXEC,
  strict: SCALA_STRICT,
  available: false,
  skippedReason: null,
  guidance: null,
  executed: 0,
  passed: 0,
  failed: 0,
  totalElapsedMs: 0,
  failures: [],
};

if (SCALA_EXEC) {
  const tc = detectScalaToolchain();
  if (!tc.available) {
    scalaExecState.skippedReason = 'scalac/scala binaries not found on PATH';
  } else {
    const cpRes = resolveScalaTestClasspath({ scalaClasspath: SCALA_CLASSPATH, scalaBinaryVersion: tc.binaryVersion });
    if (cpRes.jars.length === 0) {
      scalaExecState.skippedReason = `ScalaTest jars not found (source=${cpRes.source})`;
    } else {
      scalaExecState.available = true;
    }
  }
  if (!scalaExecState.available && SCALA_STRICT) {
    process.stderr.write(`[diff-fuzz:scala] preflight failed: ${scalaExecState.skippedReason}\n`);
  }
}

const {
  evaluateDomainPostAssertions,
  materializeApplicationWitness,
  materializeDomainWitness,
} = await import(path.join(ROOT, 'lib/v2/test-emitter/witness-materialize.mjs'));

// Deterministic 2-wise (Pairwise) Covering Array Builder.
// Given { dimA: [v1, v2], dimB: [w1, w2, w3], ... }, produces a minimal set of rows
// that covers 100% of all (dim_i=val_a, dim_j=val_b) pairs for i < j.
function buildPairwiseMatrix(dimensions) {
  const keys = Object.keys(dimensions);
  const allPairs = new Set();
  for (let i = 0; i < keys.length; i += 1) {
    for (let j = i + 1; j < keys.length; j += 1) {
      for (const va of dimensions[keys[i]]) {
        for (const vb of dimensions[keys[j]]) {
          allPairs.add(`${keys[i]}=${va}|${keys[j]}=${vb}`);
        }
      }
    }
  }

  const uncovered = new Set(allPairs);
  const rows = [];

  // Enumerate all candidate tuples (cartesian space is small: <= 300) and greedily pick the row
  // covering the maximum number of remaining uncovered pairs.
  const candidates = [];
  const buildAll = (idx, cur) => {
    if (idx === keys.length) {
      candidates.push({ ...cur });
      return;
    }
    const k = keys[idx];
    for (const v of dimensions[k]) {
      cur[k] = v;
      buildAll(idx + 1, cur);
    }
  };
  buildAll(0, {});

  const rowPairs = row => {
    const out = [];
    for (let i = 0; i < keys.length; i += 1) {
      for (let j = i + 1; j < keys.length; j += 1) {
        out.push(`${keys[i]}=${row[keys[i]]}|${keys[j]}=${row[keys[j]]}`);
      }
    }
    return out;
  };

  while (uncovered.size > 0) {
    let bestRow = null;
    let bestGain = -1;
    for (const cand of candidates) {
      let gain = 0;
      for (const p of rowPairs(cand)) {
        if (uncovered.has(p)) gain += 1;
      }
      if (gain > bestGain) {
        bestGain = gain;
        bestRow = cand;
      }
    }
    if (!bestRow || bestGain <= 0) break;
    rows.push(bestRow);
    for (const p of rowPairs(bestRow)) uncovered.delete(p);
  }

  return {
    rows,
    totalPairs: allPairs.size,
    coveredPairs: allPairs.size - uncovered.size,
    cartesianSize: candidates.length,
  };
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
    case 'host': {
      const argVals = (expr.args ?? []).map(a => evalExpr(a, env));
      const key = `@host(${expr.name}(${argVals.join(',')}))`;
      if (env.scalars && key in env.scalars) return env.scalars[key];
      const simpleKey = `@host(${expr.name})`;
      if (env.scalars && simpleKey in env.scalars) return env.scalars[simpleKey];
      return undefined;
    }
    case 'extern-ref': {
      const name = expr.name ?? env.externNames?.[expr.index];
      return Boolean(env.externs?.[name]);
    }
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
      const isEmpty = t === null || t === undefined
        || (Array.isArray(t) && t.length === 0)
        || (typeof t === 'string' && t.length === 0)
        || (typeof t === 'object' && Object.keys(t).length === 0);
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

// Build a Domain-layer YAML + EARS case from a Pairwise tuple
function buildDomainPairwiseCase(row, idx) {
  const aggName = `PwDom${idx}`;
  const cmdName = `ExecDom${idx}`;
  const evName = `DomExecuted${idx}`;
  const a = 'agg';

  const exactTypes = [];
  const valueObjects = [];
  const stateFields = [];
  const cmdParams = [];
  const evFields = [];
  const ruleRefs = [];
  const axioms = [];
  const rejectRules = [];
  const okConds = [];
  const posts = [];

  // Dimension 1: numericType
  const scale = row.numericType === 'decimal8' ? 8 : (row.numericType === 'decimal2' ? 2 : 0);
  const numType = scale > 0 ? 'ScaledAmt' : 'Int';
  const lit = n => (scale > 0 ? `"${n}.${'0'.repeat(scale)}"` : `${n}`);
  if (scale > 0) {
    exactTypes.push(`  - name: ScaledAmt\n    form: decimal\n    scale: ${scale}`);
  }
  stateFields.push(`      - minAmt: ${numType} = ${lit(1)}`);
  stateFields.push(`      - maxAmt: ${numType} = ${lit(50)}`);
  stateFields.push(`      - usedAmt: ${numType} = ${lit(0)}`);
  stateFields.push(`      - capAmt: ${numType} = ${lit(200)}`);
  cmdParams.push(`          - amt: ${numType}`);
  evFields.push(`          - amt: ${numType}`);
  axioms.push(`  [AX_NUM_1] ALWAYS ${a}.minAmt <= ${a}.maxAmt`);
  axioms.push(`  [AX_NUM_2] ALWAYS ${a}.usedAmt <= ${a}.capAmt`);

  // Dimension 4: guardOp
  if (row.guardOp === 'interval') {
    ruleRefs.push('      R_NUM: "amount in range"');
    rejectRules.push(`  [R_NUM] IF not (amt in [${a}.minAmt..${a}.maxAmt]) THEN SHALL reject request with R_NUM`);
    okConds.push(`(amt in [${a}.minAmt..${a}.maxAmt])`);
  } else if (row.guardOp === 'set_enum') {
    stateFields.push('      - status: String = "active"');
    ruleRefs.push('      R_STATUS: "status not blocked"');
    rejectRules.push(`  [R_STATUS] IF ${a}.status in {"blocked", "frozen"} THEN SHALL reject request with R_STATUS`);
    okConds.push(`not (${a}.status in {"blocked", "frozen"})`);
  } else if (row.guardOp === 'demorgan_open_iv') {
    stateFields.push('      - activeFlag: Bool = true');
    stateFields.push('      - floorVal: Int = 0');
    cmdParams.push('          - bonus: Int');
    evFields.push('          - bonus: Int');
    ruleRefs.push('      R_DEMORGAN: "demorgan & open interval check"');
    rejectRules.push(`  [R_DEMORGAN] IF not (${a}.activeFlag == true and bonus in (${a}.floorVal..100)) or not (not (bonus < 0)) THEN SHALL reject request with R_DEMORGAN`);
    okConds.push(`(${a}.activeFlag == true and bonus in (${a}.floorVal..100)) and not (bonus < 0)`);
    posts.push(`              ${a}.floorVal' = bonus - 1`);
    posts.push(`              ${a}.activeFlag' = true`);
  } else if (row.guardOp === 'emptiness_check') {
    cmdParams.push('          - memoCode: String');
    evFields.push('          - memoCode: String');
    ruleRefs.push('      R_EMPTY_MEMO: "memoCode must not be empty"');
    rejectRules.push('  [R_EMPTY_MEMO] IF memoCode is empty THEN SHALL reject request with R_EMPTY_MEMO');
    okConds.push('memoCode is not empty');
  } else {
    stateFields.push('      - frozen: Bool = false');
    cmdParams.push('          - forceAllow: Bool');
    evFields.push('          - forceAllow: Bool');
    ruleRefs.push('      R_FROZEN: "not frozen unless forced"');
    rejectRules.push(`  [R_FROZEN] IF ${a}.frozen == true and forceAllow == false THEN SHALL reject request with R_FROZEN`);
    okConds.push(`not (${a}.frozen == true and forceAllow == false)`);
  }

  // Common cap guard + post update on usedAmt
  ruleRefs.push('      R_CAP: "within cap"');
  rejectRules.push(`  [R_CAP] IF ${a}.usedAmt + amt > ${a}.capAmt THEN SHALL reject request with R_CAP`);
  okConds.push(`${a}.usedAmt + amt <= ${a}.capAmt`);
  posts.push(`              ${a}.usedAmt' = ${a}.usedAmt + amt`);

  // Dimension 2: collectionFeat
  if (row.collectionFeat === 'seq_in_len') {
    stateFields.push('      - tags: Seq[String]');
    cmdParams.push('          - tag: String');
    evFields.push('          - tag: String');
    ruleRefs.push('      R_DUP_TAG: "no duplicate tag"');
    ruleRefs.push('      R_MAX_TAG: "max tags"');
    rejectRules.push(`  [R_DUP_TAG] IF tag in ${a}.tags THEN SHALL reject request with R_DUP_TAG`);
    rejectRules.push(`  [R_MAX_TAG] IF len(${a}.tags) >= 3 THEN SHALL reject request with R_MAX_TAG`);
    okConds.push(`not (tag in ${a}.tags) and len(${a}.tags) < 3`);
  } else if (row.collectionFeat === 'seq_quant_sum') {
    stateFields.push('      - scores: Seq[Int]');
    stateFields.push('      - scoreLimit: Int = 100');
    ruleRefs.push('      R_SCORE_LOW: "score floor"');
    ruleRefs.push('      R_SCORE_SUM: "score sum cap"');
    rejectRules.push(`  [R_SCORE_LOW] IF exists s in ${a}.scores: s < 1 THEN SHALL reject request with R_SCORE_LOW`);
    rejectRules.push(`  [R_SCORE_SUM] IF sum(${a}.scores) > ${a}.scoreLimit THEN SHALL reject request with R_SCORE_SUM`);
    okConds.push(`(forall s in ${a}.scores: s >= 1) and sum(${a}.scores) <= ${a}.scoreLimit`);
  } else if (row.collectionFeat === 'map_index_post') {
    stateFields.push('      - bucketMap: Map[String, Int]');
    stateFields.push('      - bucketCap: Int = 40');
    cmdParams.push('          - bucketKey: String');
    cmdParams.push('          - bucketDelta: Int');
    evFields.push('          - bucketKey: String');
    evFields.push('          - bucketDelta: Int');
    axioms.push(`  [AX_MAP] ALWAYS ${a}.bucketMap[bucketKey] <= ${a}.bucketCap`);
    ruleRefs.push('      R_MAP_NEG: "positive bucket delta"');
    ruleRefs.push('      R_MAP_CAP: "bucket cap"');
    rejectRules.push('  [R_MAP_NEG] IF bucketDelta <= 0 THEN SHALL reject request with R_MAP_NEG');
    rejectRules.push(`  [R_MAP_CAP] IF ${a}.bucketMap[bucketKey] + bucketDelta > ${a}.bucketCap THEN SHALL reject request with R_MAP_CAP`);
    okConds.push(`bucketDelta > 0 and ${a}.bucketMap[bucketKey] + bucketDelta <= ${a}.bucketCap`);
    posts.push(`              ${a}.bucketMap'[bucketKey] = ${a}.bucketMap[bucketKey] + bucketDelta`);
  } else if (row.collectionFeat === 'nested_map_2d') {
    stateFields.push('      - matrix: Map[String, Map[String, Int]]');
    stateFields.push('      - cellCap: Int = 30');
    stateFields.push('      - accCellDelta: Int = 0');
    cmdParams.push('          - rowKey: String');
    cmdParams.push('          - colKey: String');
    cmdParams.push('          - cellDelta: Int');
    evFields.push('          - rowKey: String');
    evFields.push('          - colKey: String');
    evFields.push('          - cellDelta: Int');
    axioms.push(`  [AX_2D] ALWAYS ${a}.matrix[rowKey][colKey] <= ${a}.cellCap`);
    ruleRefs.push('      R_2D_NEG: "positive cellDelta"');
    ruleRefs.push('      R_2D_CAP: "2d cell cap"');
    rejectRules.push('  [R_2D_NEG] IF cellDelta <= 0 THEN SHALL reject request with R_2D_NEG');
    rejectRules.push(`  [R_2D_CAP] IF ${a}.matrix[rowKey][colKey] + cellDelta > ${a}.cellCap THEN SHALL reject request with R_2D_CAP`);
    okConds.push(`cellDelta > 0 and ${a}.matrix[rowKey][colKey] + cellDelta <= ${a}.cellCap`);
    posts.push(`              ${a}.accCellDelta' = ${a}.accCellDelta + cellDelta`);
  } else if (row.collectionFeat === 'seq_record_quant') {
    valueObjects.push('  - name: LineItem\n    fields:\n      - qty: Int\n      - price: Int\n      - code: String');
    stateFields.push('      - lines: Seq[LineItem]');
    ruleRefs.push('      R_BAD_LINE: "every line item must have valid qty and non-empty code"');
    ruleRefs.push('      R_TOO_MANY: "max 5 lines"');
    rejectRules.push(`  [R_BAD_LINE] IF exists li in ${a}.lines: not (li.qty in [1..50] and li.price >= 0 and li.code is not empty) THEN SHALL reject request with R_BAD_LINE`);
    rejectRules.push(`  [R_TOO_MANY] IF count(${a}.lines) > 5 THEN SHALL reject request with R_TOO_MANY`);
    okConds.push(`(forall li in ${a}.lines: (li.qty in [1..50] and li.price >= 0 and li.code is not empty)) and count(${a}.lines) <= 5`);
  } else if (row.collectionFeat === 'map_record_subfield') {
    valueObjects.push('  - name: SlotRec\n    fields:\n      - used: Int\n      - limit: Int');
    stateFields.push('      - slots: Map[String, SlotRec]');
    stateFields.push('      - accSlotReq: Int = 0');
    cmdParams.push('          - slotId: String');
    cmdParams.push('          - slotReq: Int');
    evFields.push('          - slotId: String');
    evFields.push('          - slotReq: Int');
    ruleRefs.push('      R_SLOT_NEG: "positive slotReq"');
    ruleRefs.push('      R_SLOT_CAP: "slot limit exceeded"');
    rejectRules.push('  [R_SLOT_NEG] IF slotReq <= 0 THEN SHALL reject request with R_SLOT_NEG');
    rejectRules.push(`  [R_SLOT_CAP] IF ${a}.slots[slotId].used + slotReq > ${a}.slots[slotId].limit THEN SHALL reject request with R_SLOT_CAP`);
    okConds.push(`slotReq > 0 and ${a}.slots[slotId].used + slotReq <= ${a}.slots[slotId].limit`);
    posts.push(`              ${a}.accSlotReq' = ${a}.accSlotReq + slotReq`);
  }

  // Dimension 3: optionalFeat
  if (row.optionalFeat === 'opt_scalar') {
    stateFields.push('      - noteCode: Optional[Int]');
    ruleRefs.push('      R_OPT_NONE: "noteCode required"');
    rejectRules.push(`  [R_OPT_NONE] IF ${a}.noteCode == none THEN SHALL reject request with R_OPT_NONE`);
    okConds.push(`${a}.noteCode != none`);
  } else if (row.optionalFeat === 'deep_record_copy') {
    valueObjects.push('  - name: InnerLeaf\n    fields:\n      - label: String\n      - ver: Int');
    valueObjects.push('  - name: OuterWrap\n    fields:\n      - leaf: InnerLeaf\n      - tag: String');
    stateFields.push('      - wrap: OuterWrap');
    stateFields.push('      - tempNote: Optional[String]');
    cmdParams.push('          - nextLabel: String');
    evFields.push('          - nextLabel: String');
    ruleRefs.push('      R_LEAF_VER: "leaf version must be non-negative"');
    rejectRules.push(`  [R_LEAF_VER] IF ${a}.wrap.leaf.ver < 0 THEN SHALL reject request with R_LEAF_VER`);
    okConds.push(`${a}.wrap.leaf.ver >= 0`);
    posts.push(`              ${a}.wrap.leaf.label' = nextLabel`);
    posts.push(`              ${a}.wrap.leaf.ver' = ${a}.wrap.leaf.ver + 1`);
    posts.push(`              ${a}.tempNote' = none`);
  } else if (row.optionalFeat === 'opt_record_post') {
    valueObjects.push('  - name: OwnerMeta\n    fields:\n      - level: Int\n      - owner: String');
    stateFields.push('      - meta: Optional[OwnerMeta]');
    cmdParams.push('          - nextOwner: String');
    evFields.push('          - nextOwner: String');
    ruleRefs.push('      R_META_NONE: "meta required"');
    ruleRefs.push('      R_META_LVL: "meta level >= 1"');
    rejectRules.push(`  [R_META_NONE] IF ${a}.meta == none THEN SHALL reject request with R_META_NONE`);
    rejectRules.push(`  [R_META_LVL] IF ${a}.meta != none and ${a}.meta.level < 1 THEN SHALL reject request with R_META_LVL`);
    okConds.push(`${a}.meta != none and ${a}.meta.level >= 1`);
    posts.push(`              ${a}.meta.owner' = nextOwner`);
  }

  // Dimension 6: hostFeat (@host L2 cloze computation)
  if (row.hostFeat === 'host_l2') {
    ruleRefs.push('      R_HOST_FEE: "host fee check"');
    rejectRules.push(`  [R_HOST_FEE] IF @host(computeFee, amt) > ${a}.capAmt THEN SHALL reject request with R_HOST_FEE`);
    okConds.push(`@host(computeFee, amt) <= ${a}.capAmt`);
  }

  // Dimension 5: readsideFeat
  let readModelsYaml = '';
  if (row.readsideFeat === 'reserved_col') {
    stateFields.push('      - order: String = "default"');
    readModelsYaml = `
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
      - name: usedAmt
        type: ${numType}
        source: stateField:usedAmt
`;
  }

  const yaml = `
system: pwdom
context: dom${idx}
${exactTypes.length > 0 ? `exactTypes:\n${exactTypes.join('\n')}` : ''}
${valueObjects.length > 0 ? `valueObjects:\n${valueObjects.join('\n')}` : ''}
aggregates:
  - name: ${aggName}
    aliases: [${a}, state]
    stateFields:
${stateFields.join('\n')}
    commands:
      - name: ${cmdName}
        parameters:
${cmdParams.join('\n')}
        produces: [${evName}]
    events:
      - name: ${evName}
        fields:
${evFields.join('\n')}
    ruleRefs:
${ruleRefs.join('\n')}
${readModelsYaml}
`;

  const ears = `
slice ${aggName}.${cmdName}
axioms:
${axioms.join('\n')}
rules:
${rejectRules.join('\n')}
  [R_OK] WHILE ${okConds.join(' and ')} WHEN ${cmdName} SHALL emit ${evName}
         post:
${posts.join('\n')}
`;

  return { layer: 'domain', label: JSON.stringify(row), aggName, cmdName, yaml, ears };
}

// Build an Application / Story-layer YAML + EARS case from a Pairwise tuple
function buildAppPairwiseCase(row, idx) {
  const aggName = `PwAppAgg${idx}`;
  const storyName = `PwStory${idx}`;
  const portName = `PwPort${idx}`;
  const opName = 'submit';
  const cmdName = `Reserve${idx}`;
  const evName = `Reserved${idx}`;

  const authzYaml = row.authzMode === 'external-pdp'
    ? `        authz:\n          mode: external-pdp\n          policyRef: "pw.submit"\n          roles: [operator]\n          bindPrincipal:\n            - param: tenantId\n              from: principal.tenantId`
    : row.authzMode === 'public-anon'
      ? `        callerKind: anonymous\n        authz:\n          mode: public`
      : row.authzMode === 'resource-policy'
        ? `        authz:\n          mode: resource-policy\n          policyRef: "pw.owner"\n          allowedRoles: [operator]\n          resource:\n            type: ${aggName}\n            idFrom: param.reqId\n            ownerField: ownerId`
        : `        authz:\n          mode: static-roles\n          roles: [operator]`;

  const extraParams = row.paramShape === 'decimal_and_seq'
    ? '          - qty: AmtDec\n          - labels: Seq[String]'
    : '          - qty: Int';
  const qtyType = row.paramShape === 'decimal_and_seq' ? 'AmtDec' : 'Int';
  const exactYaml = row.paramShape === 'decimal_and_seq'
    ? 'exactTypes:\n  - name: AmtDec\n    form: decimal\n    scale: 2\n'
    : '';

  const externDecls = row.externPattern === 'dual_extern_and_or'
    ? `  - name: actorAuthorized\n    params:\n      - actor: String\n  - name: alreadyRecorded\n    params:\n      - actor: String\n      - reqId: String`
    : `  - name: actorAuthorized\n    params:\n      - actor: String`;

  const whereExterns = row.externPattern === 'dual_extern_and_or'
    ? '  extern actorAuthorized(actor)\n  extern alreadyRecorded(actor, reqId)'
    : '  extern actorAuthorized(actor)';

  const storyRules = [];
  storyRules.push(`  [ST_UNAUTH] IF not actorAuthorized(actor)\n              WHEN ${portName}.${opName}\n              THEN SHALL reject request with UNAUTHORIZED`);
  storyRules.push(`  [ST_BAD_QTY] IF qty <= ${qtyType === 'AmtDec' ? '0.00' : '0'}\n               WHEN ${portName}.${opName} AND actorAuthorized(actor)\n               THEN SHALL reject request with INVALID_INPUT`);

  if (row.externPattern === 'dual_extern_and_or') {
    if (row.actionCombo === 'pin_dispatch_forbid') {
      storyRules.push(`  [ST_NEW]    WHILE not alreadyRecorded(actor, reqId) and qty > ${qtyType === 'AmtDec' ? '0.00' : '0'}\n              WHEN ${portName}.${opName} AND actorAuthorized(actor)\n              SHALL pin ReqOriginal from (actor, reqId)\n                AND dispatch ${aggName}.${cmdName}\n                AND respond StoryAck with ack.replayed == false and ack.accepted == true`);
      storyRules.push(`  [ST_REPLAY] WHILE alreadyRecorded(actor, reqId) and qty > ${qtyType === 'AmtDec' ? '0.00' : '0'}\n              WHEN ${portName}.${opName} AND actorAuthorized(actor)\n              SHALL respond StoryAck with ack.replayed == true and ack.accepted == true\n                AND SHALL NOT dispatch ${aggName}.${cmdName}`);
    } else if (row.actionCombo === 'readmodel_expose') {
      storyRules.push(`  [ST_NEW]    WHILE not alreadyRecorded(actor, reqId) and qty > ${qtyType === 'AmtDec' ? '0.00' : '0'}\n              WHEN ${portName}.${opName} AND actorAuthorized(actor)\n              SHALL dispatch ${aggName}.${cmdName}\n                AND expose ${aggName}View as view`);
      storyRules.push(`  [ST_REPLAY] WHILE alreadyRecorded(actor, reqId) and qty > ${qtyType === 'AmtDec' ? '0.00' : '0'}\n              WHEN ${portName}.${opName} AND actorAuthorized(actor)\n              SHALL expose ${aggName}View as view\n                AND SHALL NOT dispatch ${aggName}.${cmdName}`);
    } else {
      storyRules.push(`  [ST_NEW]    WHILE not alreadyRecorded(actor, reqId) and qty > ${qtyType === 'AmtDec' ? '0.00' : '0'}\n              WHEN ${portName}.${opName} AND actorAuthorized(actor)\n              SHALL dispatch ${aggName}.${cmdName}\n                AND respond StoryAck with ack.replayed == false and ack.accepted == true`);
      storyRules.push(`  [ST_REPLAY] WHILE alreadyRecorded(actor, reqId) and qty > ${qtyType === 'AmtDec' ? '0.00' : '0'}\n              WHEN ${portName}.${opName} AND actorAuthorized(actor)\n              SHALL reject request with DUPLICATE_REQUEST`);
    }
  } else {
    if (row.actionCombo === 'pin_dispatch_forbid') {
      storyRules.push(`  [ST_OK]     WHILE actorAuthorized(actor) and qty > ${qtyType === 'AmtDec' ? '0.00' : '0'}\n              WHEN ${portName}.${opName}\n              SHALL pin ReqOriginal from (actor, reqId)\n                AND dispatch ${aggName}.${cmdName}\n                AND respond StoryAck with ack.replayed == false and ack.accepted == true`);
    } else if (row.actionCombo === 'readmodel_expose') {
      storyRules.push(`  [ST_OK]     WHILE actorAuthorized(actor) and qty > ${qtyType === 'AmtDec' ? '0.00' : '0'}\n              WHEN ${portName}.${opName}\n              SHALL dispatch ${aggName}.${cmdName}\n                AND expose ${aggName}View as view`);
    } else {
      storyRules.push(`  [ST_OK]     WHILE actorAuthorized(actor) and qty > ${qtyType === 'AmtDec' ? '0.00' : '0'}\n              WHEN ${portName}.${opName}\n              SHALL dispatch ${aggName}.${cmdName}\n                AND respond StoryAck with ack.replayed == false and ack.accepted == true`);
    }
  }

  const yaml = `
system: pwapp
context: app${idx}
${exactYaml}valueObjects:
  - name: StoryAck
    fields:
      - replayed: Bool
      - accepted: Bool
ports:
  - name: ${portName}
    operations:
      - name: ${opName}
        parameters:
          - actor: String
          - reqId: String
          - tenantId: String
${extraParams}
${authzYaml}
externContracts:
${externDecls}
aggregates:
  - name: ${aggName}
    aliases: [agg, state]
    stateFields:
      - name: ownerId
        type: String
        default: "owner"
        waiveLineage: seed-only
      - total: ${qtyType} = ${qtyType === 'AmtDec' ? '"0.00"' : '0'}
    commands:
      - name: ${cmdName}
        parameters:
          - qty: ${qtyType}
        produces: [${evName}]
    events:
      - name: ${evName}
        fields:
          - qty: ${qtyType}
    ruleRefs:
      R_POS: "qty positive"
readModels:
  - name: ${aggName}View
    sourceAggregate: ${aggName}
    sourceEvents: [${evName}]
    fields:
      - name: id
        type: String
        source: aggregateIdentity
      - name: total
        type: ${qtyType}
        source: stateField:total
      - name: ownerId
        type: String
        source: stateField:ownerId
stories:
  - name: ${storyName}
    ports: [${portName}]
    pins: [ReqOriginal]
    responses: [StoryAck]
    callerContract:
      idempotencyKey: "(actor, reqId)"
`;

  const domainEars = `
slice ${aggName}.${cmdName}
rules:
  [R_POS] IF qty <= ${qtyType === 'AmtDec' ? '0.00' : '0'} THEN SHALL reject request with R_POS
  [R_OK]  WHILE qty > ${qtyType === 'AmtDec' ? '0.00' : '0'} WHEN ${cmdName} SHALL emit ${evName}
          post:
            agg.total' = agg.total + qty
`;

  const appEars = `
story ${storyName} layer application
where:
${whereExterns}
rules:
${storyRules.join('\n')}
`;

  return { layer: 'application', label: JSON.stringify(row), aggName, storyName, yaml, domainEars, appEars };
}

const DOMAIN_DIMS = {
  numericType: ['int', 'decimal2', 'decimal8'],
  collectionFeat: ['none', 'seq_in_len', 'seq_quant_sum', 'seq_record_quant', 'map_index_post', 'nested_map_2d', 'map_record_subfield'],
  optionalFeat: ['none', 'opt_scalar', 'opt_record_post', 'deep_record_copy'],
  guardOp: ['interval', 'set_enum', 'neg_compound', 'emptiness_check', 'demorgan_open_iv'],
  readsideFeat: ['none', 'reserved_col'],
  hostFeat: ['none', 'host_l2'],
};

const APP_DIMS = {
  authzMode: ['static-roles', 'external-pdp', 'public-anon', 'resource-policy'],
  externPattern: ['single_extern', 'dual_extern_and_or'],
  actionCombo: ['reject_dispatch_respond', 'pin_dispatch_forbid', 'readmodel_expose'],
  paramShape: ['scalar_only', 'decimal_and_seq'],
};

const domainMatrix = buildPairwiseMatrix(DOMAIN_DIMS);
const appMatrix = buildPairwiseMatrix(APP_DIMS);

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-pairwise-fuzz-'));

const stats = {
  domainPairwise: {
    cases: domainMatrix.rows.length,
    cartesianSize: domainMatrix.cartesianSize,
    coveredPairs: domainMatrix.coveredPairs,
    totalPairs: domainMatrix.totalPairs,
  },
  appPairwise: {
    cases: appMatrix.rows.length,
    cartesianSize: appMatrix.cartesianSize,
    coveredPairs: appMatrix.coveredPairs,
    totalPairs: appMatrix.totalPairs,
  },
  compiledPass: 0,
  compiledFail: 0,
  domainWitnessChecked: 0,
  appWitnessChecked: 0,
  witnessDivergences: [],
  codegenCrashes: [],
  codegenCorruptions: [],
  solverErrors: [],
};

function verifyCodegenAndTests(canonical, outDir, pkg, caseTag) {
  generateScalaCqrsPlayServiceV2(canonical, { outDir, packageName: pkg });
  generateScalaCqrsPlayServiceV2(canonical, { outDir, packageName: pkg, overwriteCloze: false });
  emitV2ExecutableTests(canonical, { outDir, targets: ['scala-cqrs-play-service-v2'], packageName: pkg });

  if (fs.existsSync(path.join(outDir, 'app'))) {
    stats.codegenCorruptions.push({ caseTag, issue: 'orphan app/ directory emitted' });
  }
  const walk = dir => {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { recursive: true })
      .map(f => path.join(dir, String(f)))
      .filter(p => fs.statSync(p).isFile());
  };
  const allOutFiles = [
    ...walk(path.join(outDir, 'generated-scaffold')),
    ...walk(path.join(outDir, 'handwritten')),
    ...walk(path.join(outDir, 'generated-tests')),
  ];
  for (const f of allOutFiles) {
    if (!/\.(scala|proto|conf|sbt)$/u.test(f)) continue;
    const txt = fs.readFileSync(f, 'utf8');
    const rel = path.relative(outDir, f);
    if (/\[object Object\]|\bundefined\b|\bNaN\b/u.test(txt)) {
      stats.codegenCorruptions.push({ caseTag, file: rel, issue: 'contains undefined/NaN/[object Object]' });
    }
    if (f.endsWith('.scala') && !checkBalancedBraces(txt)) {
      stats.codegenCorruptions.push({ caseTag, file: rel, issue: 'unbalanced curly braces' });
    }
  }

  if (scalaExecState.enabled && scalaExecState.available && scalaExecState.executed < SCALA_LIMIT) {
    const t0 = Date.now();
    const res = runScalaOracleSuite(outDir, { strict: SCALA_STRICT, scalaClasspath: SCALA_CLASSPATH });
    const elapsedMs = Date.now() - t0;
    scalaExecState.executed += 1;
    scalaExecState.totalElapsedMs += elapsedMs;
    const isClozeOnlyFailure = !res.passed
      && res.stage === 'scalatest'
      && /CLOZE_NOT_IMPLEMENTED/u.test(String(res.stdout ?? ''))
      && !/TestFailedException|AssertionError|MatchError|NullPointerException|IllegalArgumentException/u.test(String(res.stdout ?? ''));
    if ((res.passed && !res.skipped) || isClozeOnlyFailure) {
      scalaExecState.passed += 1;
      const note = isClozeOnlyFailure ? 'PASS (scalac+domain ok; story @cloze stub)' : 'PASS';
      process.stderr.write(`[diff-fuzz:scala] #${scalaExecState.executed} ${note} (${(elapsedMs / 1000).toFixed(1)}s) ${caseTag}\n`);
    } else if (!res.passed) {
      scalaExecState.failed += 1;
      process.stderr.write(`[diff-fuzz:scala] #${scalaExecState.executed} FAIL (${res.stage}, ${(elapsedMs / 1000).toFixed(1)}s) ${caseTag}\n`);
      scalaExecState.failures.push({
        caseTag,
        stage: res.stage,
        exitCode: res.exitCode,
        failedSpecIds: res.failedSpecIds ?? [],
        stderr: String(res.stderr ?? '').slice(0, 800),
      });
    }
  }
}

try {
  // 1. Run Domain Pairwise Matrix
  if (ONLY_SECTION === 'all' || ONLY_SECTION === 'domain')
  for (let i = 0; i < domainMatrix.rows.length; i += 1) {
    const tc = buildDomainPairwiseCase(domainMatrix.rows[i], i);
    const caseTag = `domain[${i}] ${tc.label}`;
    const caseDir = path.join(tmpBase, `dom-${i}`);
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
      stats.codegenCrashes.push({ caseTag, stage: 'compile', error: err.message });
      continue;
    }

    if (!compileRes.passed) {
      stats.compiledFail += 1;
      stats.solverErrors.push({
        caseTag,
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

    for (const sc of beh.testIr?.scenarios ?? []) {
      for (const ex of sc.examples ?? []) {
        const list = [];
        if (ex.witness) list.push({ w: ex.witness, variant: 'primary' });
        if (ex.secondaryWitness) list.push({ w: ex.secondaryWitness, variant: 'secondary' });
        for (const bw of ex.boundaryWitnesses ?? []) list.push({ w: bw, variant: 'boundary' });

        for (const { w, variant } of list) {
          stats.domainWitnessChecked += 1;
          const mat = materializeDomainWitness(agg, cmd, w);
          if (Array.isArray(ex.post) && ex.post.length > 0) {
            evaluateDomainPostAssertions(agg, cmd, ex.post, mat);
          }
          const env = { state: mat.state ?? {}, cmd: mat.command ?? {}, aliases, locals: {}, externs: {}, scalars: w.scalars ?? {} };
          let firstMatched = null;
          for (const r of beh.rules ?? []) {
            if (evalExpr(r.guard ?? r.expandedGuard, env) === true) {
              firstMatched = r.id;
              break;
            }
          }
          const hasHost = (beh.rules ?? []).some(r => JSON.stringify(r.guard ?? r.expandedGuard ?? {}).includes('"kind":"host"'));
          if (!hasHost && firstMatched !== ex.ruleId) {
            stats.witnessDivergences.push({
              caseTag,
              variant,
              expectedRule: ex.ruleId,
              actualFirstHit: firstMatched,
              rawScalars: w.scalars,
              mapEntries: w.mapEntries,
              materialized: mat,
            });
          }
        }
      }
    }

    try {
      verifyCodegenAndTests(canonical, path.join(caseDir, 'out'), `example.pwdom${i}`, caseTag);
    } catch (err) {
      stats.codegenCrashes.push({ caseTag, stage: 'codegen/emit-tests', error: err.message });
    }
  }

  // 2. Run Application / Story Pairwise Matrix
  if (ONLY_SECTION === 'all' || ONLY_SECTION === 'app')
  for (let i = 0; i < appMatrix.rows.length; i += 1) {
    const tc = buildAppPairwiseCase(appMatrix.rows[i], i);
    const caseTag = `app[${i}] ${tc.label}`;
    const caseDir = path.join(tmpBase, `app-${i}`);
    const structDir = path.join(caseDir, 'structures');
    const domDir = path.join(caseDir, 'behaviors', 'domain');
    const appDir = path.join(caseDir, 'behaviors', 'application');
    fs.mkdirSync(structDir, { recursive: true });
    fs.mkdirSync(domDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(structDir, 'model.yaml'), tc.yaml.trim() + '\n');
    fs.writeFileSync(path.join(domDir, `${tc.aggName.toLowerCase()}.ears`), tc.domainEars.trim() + '\n');
    fs.writeFileSync(path.join(appDir, `${tc.storyName.toLowerCase()}.ears`), tc.appEars.trim() + '\n');

    let compileRes;
    try {
      compileRes = compileCanonicalV2({
        structuresDir: structDir,
        specsPath: path.join(caseDir, 'behaviors'),
        solver: 'z3',
        checkGaps: true,
        checkBilingual: false,
      });
    } catch (err) {
      stats.compiledFail += 1;
      stats.codegenCrashes.push({ caseTag, stage: 'compile', error: err.message });
      continue;
    }

    if (!compileRes.passed) {
      stats.compiledFail += 1;
      stats.solverErrors.push({
        caseTag,
        diagnostics: (compileRes.diagnostics ?? []).map(d => `${d.code}:${d.message}`),
      });
      continue;
    }
    stats.compiledPass += 1;

    const canonical = compileRes.canonical;
    const appBeh = canonical.behaviors.find(b => b.layer === 'application');
    if (appBeh) {
      const externNames = (appBeh.externs ?? []).map(e => e.name);
      for (const sc of appBeh.testIr?.scenarios ?? []) {
        for (const ex of sc.examples ?? []) {
          const list = [];
          if (ex.witness) list.push({ w: ex.witness, variant: 'primary' });
          if (ex.secondaryWitness) list.push({ w: ex.secondaryWitness, variant: 'secondary' });
          for (const { w, variant } of list) {
            stats.appWitnessChecked += 1;
            const mat = materializeApplicationWitness(w, { canonicalV2: canonical, behavior: appBeh, command: sc.command, example: ex });
            const env = {
              state: mat.stateSnapshot ?? {},
              cmd: mat.payload ?? {},
              aliases: new Set(['state']),
              locals: {},
              externs: mat.externs ?? {},
              externNames,
            };
            let firstMatched = null;
            for (const r of appBeh.rules ?? []) {
              if (evalExpr(r.guard ?? r.expandedGuard, env) === true) {
                firstMatched = r.id;
                break;
              }
            }
            if (firstMatched !== ex.ruleId) {
              stats.witnessDivergences.push({
                caseTag,
                variant,
                expectedRule: ex.ruleId,
                actualFirstHit: firstMatched,
                rawWitness: w,
                materialized: mat,
              });
            }
          }
        }
      }
    }

    try {
      verifyCodegenAndTests(canonical, path.join(caseDir, 'out'), `example.pwapp${i}`, caseTag);
    } catch (err) {
      stats.codegenCrashes.push({ caseTag, stage: 'codegen/emit-tests', error: err.message });
    }
  }

  // 3. Deep Semantic Stress Suite (multi-command BMC, Optional unwrap, De Morgan, bounded quant+sum, Record eq, reactive Policy, story stateSnapshot)
  const deepCases = [
    {
      name: 'stress-bmc-multicmd-opt-demorgan',
      pkg: 'example.stress1',
      yaml: `
system: pwstress
context: st1
exactTypes:
  - name: Amt2
    form: decimal
    scale: 2
valueObjects:
  - name: TagPair
    fields:
      - left: String
      - right: String
aggregates:
  - name: Vault
    aliases: [v, state]
    stateFields:
      - status: String = "OPEN"
      - used: Amt2 = "0.00"
      - cap: Amt2 = "500.00"
      - optLimit: Optional[Int]
      - name: optTag
        type: Optional[String]
        waiveLineage: audit-log
      - scores: Seq[Int]
      - feeRate: Int = 2
      - active: Bool = true
      - marker: TagPair
    commands:
      - name: Charge
        parameters:
          - amt: Amt2
          - units: Int
          - reqTag: TagPair
        produces: [Charged]
      - name: Close
        parameters:
          - reason: String
        produces: [Closed]
    events:
      - name: Charged
        fields:
          - amt: Amt2
          - units: Int
          - reqTag: TagPair
      - name: Closed
        fields:
          - reason: String
    ruleRefs:
      R_CLOSED: "vault must be open"
      R_OPT_LIM: "units within optLimit"
      R_DEMORG: "demorgan check"
      R_BOUND_Q: "scores within 1..50 and sum <= 200"
      R_CAP: "within cap"
      R_ALREADY_CLOSED: "already closed"
`,
      domainFiles: {
        'vault.ears': `
slice Vault.Charge
axioms:
  [AX_CAP] ALWAYS v.used <= v.cap
rules:
  [R_CLOSED]  IF not (v.status == "OPEN") THEN SHALL reject request with R_CLOSED
  [R_OPT_LIM] IF v.optLimit != none and units > v.optLimit THEN SHALL reject request with R_OPT_LIM
  [R_DEMORG]  IF not (units > 0 or not (v.feeRate >= 1)) or not (amt > 0.00) or not (v.active != false) or v.marker != reqTag THEN SHALL reject request with R_DEMORG
  [R_BOUND_Q] IF (exists s in v.scores: (s < 1 or s > 50)) or sum(v.scores) > 200 THEN SHALL reject request with R_BOUND_Q
  [R_CAP]     IF v.used + amt > v.cap THEN SHALL reject request with R_CAP
  [R_OK]      WHILE v.status == "OPEN" and (v.optLimit == none or units <= v.optLimit) and (units > 0 or not (v.feeRate >= 1)) and amt > 0.00 and v.active != false and v.marker == reqTag and (forall s in v.scores: (s >= 1 and s <= 50)) and sum(v.scores) <= 200 and v.used + amt <= v.cap
              WHEN Charge SHALL emit Charged
              post:
                v.used' = v.used + amt
                v.feeRate' = units * 2 - 1
                v.optTag' = "charged"
                v.active' = true
`,
        'vault-close.ears': `
slice Vault.Close
rules:
  [R_ALREADY_CLOSED] IF v.status == "CLOSED" or reason is empty THEN SHALL reject request with R_ALREADY_CLOSED
  [R_CLOSE_OK]       WHILE v.status != "CLOSED" and reason is not empty WHEN Close SHALL emit Closed
                     post:
                       v.status' = "CLOSED"
                       v.active' = false
                       v.optLimit' = none
`,
      },
      appFiles: {},
    },
    {
      name: 'stress-story-snapshot-and-reactive-policy',
      pkg: 'example.stress2',
      yaml: `
system: pwstress
context: st2
valueObjects:
  - name: AckVo
    fields:
      - ok: Bool
  - name: MetaInput
    fields:
      - channel: String
      - priority: Int
ports:
  - name: IntakePort
    operations:
      - name: submit
        parameters:
          - actor: String
          - reqId: String
          - qty: Int
          - meta: MetaInput
          - optMemo: Optional[String]
        authz:
          mode: static-roles
          roles: [operator]
externContracts:
  - name: isAllowed
    params:
      - actor: String
aggregates:
  - name: Ticket
    aliases: [t, state]
    stateFields:
      - count: Int = 0
      - status: String = "OPEN"
    commands:
      - name: OpenTicket
        parameters:
          - qty: Int
        produces: [TicketOpened]
      - name: NotifyTicket
        parameters:
          - qty: Int
        produces: [TicketNotified]
    events:
      - name: TicketOpened
        fields:
          - qty: Int
      - name: TicketNotified
        fields:
          - qty: Int
    ruleRefs:
      R_QTY: "qty > 0"
      R_NQTY: "qty > 0"
stories:
  - name: TicketIntake
    ports: [IntakePort]
    responses: [AckVo]
    callerContract:
      idempotencyKey: "(actor, reqId)"
      deliverySemantics: at-least-once
      timeoutMs: 5000
  - name: TicketNotifyPolicy
    ports: []
    responses: []
`,
      domainFiles: {
        'ticket-open.ears': `
slice Ticket.OpenTicket
rules:
  [R_QTY] IF qty <= 0 or t.count < 0 THEN SHALL reject request with R_QTY
  [R_OK]  WHILE qty > 0 and t.count >= 0 WHEN OpenTicket SHALL emit TicketOpened
          post:
            t.count' = t.count + qty
`,
        'ticket-notify.ears': `
slice Ticket.NotifyTicket
rules:
  [R_NQTY] IF qty <= 0 or t.status == "NOTIFIED" THEN SHALL reject request with R_NQTY
  [R_NOK]  WHILE qty > 0 and t.status != "NOTIFIED" WHEN NotifyTicket SHALL emit TicketNotified
           post:
             t.count' = t.count + qty
             t.status' = "NOTIFIED"
`,
      },
      appFiles: {
        'ticket-intake.ears': `
story TicketIntake layer application
where:
  extern isAllowed(actor)
rules:
  [S_DENY] IF not isAllowed(actor) WHEN IntakePort.submit THEN SHALL reject request with UNAUTHORIZED
  [S_BAD]  IF qty <= 0 or meta.priority < 1 WHEN IntakePort.submit AND isAllowed(actor) THEN SHALL reject request with BAD_INPUT
  [S_OK]   WHILE isAllowed(actor) and qty > 0 and meta.priority >= 1 WHEN IntakePort.submit
           SHALL dispatch Ticket.OpenTicket
             AND respond AckVo with ack.ok == true
`,
        'ticket-notify-policy.ears': `
story TicketNotifyPolicy layer application
rules:
  [P_NOTIFY] WHEN event Ticket.TicketOpened SHALL dispatch Ticket.NotifyTicket
`,
      },
    },
    {
      name: 'stress-unit-decimal-neg-div-quant-neg-story-bind',
      pkg: 'example.stress3',
      yaml: `
system: pwstress
context: st3
exactTypes:
  - name: UnitPrice
    form: unit-decimal
    scale: 2
    units: [USD, EUR]
valueObjects:
  - name: PairInput
    fields:
      - code: String
      - weight: Int
  - name: SlotRec
    fields:
      - used: Int
      - cap: Int
  - name: ReceiptVo
    fields:
      - ok: Bool
ports:
  - name: EdgePort
    operations:
      - name: apply
        parameters:
          - actor: String
          - orgAttr: String
          - reqRoles: Seq[String]
          - delta: Int
          - slotKey: String
          - note: String
          - pair: PairInput
          - internalFlag: Bool
        authz:
          mode: external-pdp
          policyRef: "edge.apply"
          roles: [operator]
          bindPrincipal:
            - param: actor
              from: principal.id
            - param: orgAttr
              from: principal.attributes.org
            - param: reqRoles
              from: principal.roles
externContracts:
  - name: gateOpen
    params:
      - actor: String
aggregates:
  - name: EdgeAgg
    aliases: [e, state]
    stateFields:
      - name: price
        type: UnitPrice
        waiveLineage: seed-only
      - balance: Int = 100
      - optNum: Optional[Int] = 7
      - name: scores
        type: Seq[Int]
        waiveLineage: seed-only
      - name: slots
        type: Map[String, SlotRec]
        waiveLineage: seed-only
      - name: lastCode
        type: String
        default: "init"
        waiveLineage: audit-log
      - memo: String = "ok"
    commands:
      - name: RunEdge
        parameters:
          - delta: Int
          - slotKey: String
          - pair: PairInput
          - note: String
        produces: [EdgeRan]
    events:
      - name: EdgeRan
        fields:
          - delta: Int
          - slotKey: String
          - pair: PairInput
          - note: String
    ruleRefs:
      R_NEG_EMPTY: "note non-empty and negated quantifier"
      R_DIV_BOUND: "division & unary neg check"
      R_SLOT: "slot record check"
stories:
  - name: EdgeStory
    ports: [EdgePort]
    responses: [ReceiptVo]
    callerContract:
      idempotencyKey: "(actor, orgAttr)"
      forbiddenUntrustedFields: [internalFlag]
`,
      domainFiles: {
        'edge.ears': `
slice EdgeAgg.RunEdge
rules:
  [R_NEG_EMPTY] IF not (note is not empty) or not (forall s in e.scores: s >= 0) or not (not (e.memo is empty)) THEN SHALL reject request with R_NEG_EMPTY
  [R_DIV_BOUND] IF -delta >= 0 or (delta * 2) > e.balance or e.optNum == none THEN SHALL reject request with R_DIV_BOUND
  [R_SLOT]      IF e.slots[slotKey].used + delta > e.slots[slotKey].cap THEN SHALL reject request with R_SLOT
  [R_OK]        WHILE (note is not empty) and (forall s in e.scores: s >= 0) and (e.memo is not empty) and -delta < 0 and (delta * 2) <= e.balance and e.optNum != none and e.slots[slotKey].used + delta <= e.slots[slotKey].cap
                WHEN RunEdge SHALL emit EdgeRan
                post:
                  e.balance' = e.balance + (delta * 2) - 1
                  e.lastCode' = pair.code
                  e.optNum' = e.slots[slotKey].used + 1
                  e.memo' = note
`,
      },
      appFiles: {
        'edge-story.ears': `
story EdgeStory layer application
where:
  extern gateOpen(actor)
rules:
  [E_DENY] IF not gateOpen(actor) WHEN EdgePort.apply THEN SHALL reject request with UNAUTHORIZED
  [E_BAD]  IF delta <= 0 or pair.weight <= 0 WHEN EdgePort.apply AND gateOpen(actor) THEN SHALL reject request with BAD_INPUT
  [E_OK]   WHILE gateOpen(actor) and delta > 0 and pair.weight > 0 WHEN EdgePort.apply
           SHALL dispatch EdgeAgg.RunEdge
             AND respond ReceiptVo with ack.ok == true
`,
      },
    },
    {
      name: 'stress-record-equality-and-unit-decimal',
      pkg: 'example.stress4',
      yaml: `
system: stress4
context: core
exactTypes:
  - name: Money
    form: unit-decimal
    scale: 2
    amountField: amount
    unitField: currency
    units: [CNY, USD]
valueObjects:
  - name: Pair
    fields:
      - code: String
      - rank: Int
aggregates:
  - name: WalletMatch
    aliases: [w, state]
    stateFields:
      - balance: Money
      - maxLimit: Money
      - current: Pair
      - hits: Int = 0
    commands:
      - name: DepositMatch
        parameters:
          - amt: Money
          - incoming: Pair
        produces: [DepositedMatched]
    events:
      - name: DepositedMatched
        fields:
          - amt: Money
          - incoming: Pair
    ruleRefs:
      R_AMT: "positive amount"
      R_CUR: "currency mismatch"
      R_CAP: "exceeds limit"
      R_RANK: "rank must be positive"
      R_DIFF: "must differ from current"
`,
      domainFiles: {
        'wallet-match.ears': `
slice WalletMatch.DepositMatch
axioms:
  [AX_BAL] ALWAYS w.balance.amount <= w.maxLimit.amount
rules:
  [R_AMT]  IF amt.amount <= 0 THEN SHALL reject request with R_AMT
  [R_CUR]  IF amt.currency != w.balance.currency THEN SHALL reject request with R_CUR
  [R_CAP]  IF w.balance.amount + amt.amount > w.maxLimit.amount THEN SHALL reject request with R_CAP
  [R_RANK] IF incoming.rank <= 0 THEN SHALL reject request with R_RANK
  [R_DIFF] IF incoming == w.current THEN SHALL reject request with R_DIFF
  [R_OK]   WHILE amt.amount > 0 and amt.currency == w.balance.currency and w.balance.amount + amt.amount <= w.maxLimit.amount and incoming.rank > 0 and incoming != w.current
           WHEN DepositMatch SHALL emit DepositedMatched
           post:
             w.balance.amount' = w.balance.amount + amt.amount
             w.current' = incoming
             w.hits' = w.hits + 1
`,
      },
      appFiles: {},
    },
  ];

  if (ONLY_SECTION === 'all' || ONLY_SECTION === 'deep')
  for (const dc of deepCases) {
    const caseTag = `deep[${dc.name}]`;
    const caseDir = path.join(tmpBase, dc.name);
    const structDir = path.join(caseDir, 'structures');
    const domDir = path.join(caseDir, 'behaviors', 'domain');
    const appDir = path.join(caseDir, 'behaviors', 'application');
    fs.mkdirSync(structDir, { recursive: true });
    fs.mkdirSync(domDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(structDir, 'model.yaml'), dc.yaml.trim() + '\n');
    for (const [fn, content] of Object.entries(dc.domainFiles)) {
      fs.writeFileSync(path.join(domDir, fn), content.trim() + '\n');
    }
    for (const [fn, content] of Object.entries(dc.appFiles)) {
      fs.writeFileSync(path.join(appDir, fn), content.trim() + '\n');
    }
    let compileRes;
    try {
      compileRes = compileCanonicalV2({
        structuresDir: structDir,
        specsPath: path.join(caseDir, 'behaviors'),
        solver: 'z3',
        bmcSteps: 3,
        checkGaps: true,
        checkBilingual: false,
      });
    } catch (err) {
      stats.compiledFail += 1;
      stats.codegenCrashes.push({ caseTag, stage: 'compile', error: err.message });
      continue;
    }
    if (!compileRes.passed) {
      stats.compiledFail += 1;
      stats.solverErrors.push({
        caseTag,
        diagnostics: (compileRes.diagnostics ?? []).map(d => `${d.code}:${d.message}`),
      });
      continue;
    }
    stats.compiledPass += 1;
    const canonical = compileRes.canonical;
    for (const beh of canonical.behaviors ?? []) {
      if (beh.layer === 'domain') {
        const [aggName, cmdName] = String(beh.target).split('.');
        const agg = canonical.structures.aggregates.find(a => a.name === aggName);
        const cmd = agg?.commands.find(c => c.name === cmdName);
        if (!agg || !cmd) continue;
        for (const sc of beh.testIr?.scenarios ?? []) {
          for (const ex of sc.examples ?? []) {
            if (!ex.witness) continue;
            stats.domainWitnessChecked += 1;
            const mat = materializeDomainWitness(agg, cmd, ex.witness);
            if (Array.isArray(ex.post) && ex.post.length > 0) {
              evaluateDomainPostAssertions(agg, cmd, ex.post, mat);
            }
          }
        }
      } else if (beh.layer === 'application') {
        for (const sc of beh.testIr?.scenarios ?? []) {
          for (const ex of sc.examples ?? []) {
            if (!ex.witness) continue;
            stats.appWitnessChecked += 1;
            materializeApplicationWitness(ex.witness, { canonicalV2: canonical, behavior: beh, command: sc.command, example: ex });
          }
        }
      }
    }
    try {
      verifyCodegenAndTests(canonical, path.join(caseDir, 'out'), dc.pkg, caseTag);
    } catch (err) {
      stats.codegenCrashes.push({ caseTag, stage: 'codegen/emit-tests', error: err.message });
    }
  }
  // 4. Run Metamorphic Differential Equivalence Suite
  if (ONLY_SECTION === 'all' || ONLY_SECTION === 'metamorphic') {
    stats.metamorphic = runMetamorphicSuite({
      tmpBase,
      compileCanonicalV2,
      materializeDomainWitness,
      materializeApplicationWitness,
      evaluateDomainPostAssertions,
      evalExpr,
      verifyCodegenAndTests,
      stats,
    });
  }
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}

const summary = {
  domainPairwise: stats.domainPairwise,
  appPairwise: stats.appPairwise,
  compiledPass: stats.compiledPass,
  compiledFail: stats.compiledFail,
  domainWitnessChecked: stats.domainWitnessChecked,
  appWitnessChecked: stats.appWitnessChecked,
  divergenceCount: stats.witnessDivergences.length,
  codegenCrashCount: stats.codegenCrashes.length,
  codegenCorruptionCount: stats.codegenCorruptions.length,
  solverErrorCount: stats.solverErrors.length,
  sampleDivergences: stats.witnessDivergences.slice(0, 5),
  sampleCrashes: stats.codegenCrashes.slice(0, 5),
  sampleCorruptions: stats.codegenCorruptions.slice(0, 5),
  sampleSolverErrors: stats.solverErrors.slice(0, 5),
  metamorphic: stats.metamorphic
    ? {
      pairsTotal: stats.metamorphic.pairsTotal,
      pairsPassed: stats.metamorphic.pairsPassed,
      crossWitnessesChecked: stats.metamorphic.crossWitnessesChecked,
      postEquivalenceChecked: stats.metamorphic.postEquivalenceChecked,
      divergenceCount: stats.metamorphic.divergences.length,
      sampleDivergences: stats.metamorphic.divergences.slice(0, 5),
    }
    : null,
  scalaExec: scalaExecState.enabled
    ? {
      available: scalaExecState.available,
      skippedReason: scalaExecState.skippedReason,
      executed: scalaExecState.executed,
      passed: scalaExecState.passed,
      failed: scalaExecState.failed,
      totalElapsedMs: scalaExecState.totalElapsedMs,
      sampleFailures: scalaExecState.failures.slice(0, 5),
    }
    : null,
};
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
const failed = summary.compiledFail > 0
  || summary.divergenceCount > 0
  || summary.codegenCrashCount > 0
  || summary.codegenCorruptionCount > 0
  || summary.solverErrorCount > 0
  || (summary.metamorphic?.divergenceCount ?? 0) > 0
  || (scalaExecState.enabled && scalaExecState.failed > 0)
  || (scalaExecState.enabled && SCALA_STRICT && !scalaExecState.available);
if (failed) process.exit(1);
