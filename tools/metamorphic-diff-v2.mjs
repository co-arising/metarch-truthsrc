// Metamorphic Differential Testing Suite for metarch-truthsrc (`scala-cqrs-play-service-v2`).
//
// For each semantics-preserving transformation pair (Spec A <-> Spec B):
//   1. Compiles both A and B with `compileCanonicalV2` (full Z3 + gap check + witness extraction).
//   2. Bidirectional Z3 Witness Cross-Evaluation:
//        - Every Z3 witness (primary, secondary, boundary) from A is materialized and evaluated
//          against BOTH A's rules and B's rules using an independent AST interpreter.
//        - Every Z3 witness from B is materialized and evaluated against BOTH B's rules and A's rules.
//        - Verifies outcome equivalence (accept vs reject + identical rejection reason code).
//        - For accepted witnesses with post-state assignments, verifies `evaluateDomainPostAssertions`
//          produces identical post-state values (after alpha-rename mapping when applicable).
//   3. Runs Scala codegen + locked ScalaTest emission (and optional real `scalac`+ScalaTest execution)
//      on BOTH A and B.

import fs from 'node:fs';
import path from 'node:path';

function mapObjectKeys(obj, keyMap) {
  if (!obj || typeof obj !== 'object' || !keyMap) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[keyMap[k] ?? k] = v;
  }
  return out;
}

function invertMap(keyMap) {
  if (!keyMap) return null;
  const inv = {};
  for (const [k, v] of Object.entries(keyMap)) inv[v] = k;
  return inv;
}

function ruleOutcome(rule) {
  if (!rule) return { kind: 'none', reason: null };
  const actions = rule.actions ?? [];
  const rejectAct = actions.find(a => a.kind === 'reject');
  if (rejectAct) {
    return { kind: 'reject', reason: rejectAct.reason ?? rejectAct.code ?? rule.id };
  }
  const emitAct = actions.find(a => a.kind === 'emit');
  if (emitAct) return { kind: 'emit', reason: emitAct.event ?? 'emit' };
  const dispatchAct = actions.find(a => a.kind === 'dispatch');
  if (dispatchAct) return { kind: 'dispatch', reason: dispatchAct.target ?? 'dispatch' };
  return { kind: rule.kind ?? 'other', reason: rule.id };
}

function evaluateDomainVerdict(beh, agg, mat, w, evalExpr) {
  const aliases = new Set(['state', ...(agg.aliases ?? []), agg.name.toLowerCase()]);
  const env = {
    state: mat.state ?? {},
    cmd: mat.command ?? {},
    aliases,
    locals: {},
    externs: {},
    scalars: w.scalars ?? {},
  };
  for (const r of beh.rules ?? []) {
    if (evalExpr(r.guard ?? r.expandedGuard, env) === true) {
      return { ruleId: r.id, outcome: ruleOutcome(r) };
    }
  }
  return { ruleId: null, outcome: { kind: 'none', reason: null } };
}

function evaluateAppVerdict(appBeh, mat, w, evalExpr) {
  const externNames = (appBeh.externs ?? []).map(e => e.name);
  const externs = {};
  for (const name of externNames) {
    externs[name] = Boolean(mat.externs?.[name] ?? w.externs?.[name]);
  }
  const env = {
    state: {},
    cmd: mat.payload ?? mat.command ?? {},
    aliases: new Set(),
    locals: {},
    externs,
    externNames,
    scalars: w.scalars ?? {},
  };
  for (const r of appBeh.rules ?? []) {
    if (evalExpr(r.guard ?? r.expandedGuard, env) === true) {
      return { ruleId: r.id, outcome: ruleOutcome(r) };
    }
  }
  return { ruleId: null, outcome: { kind: 'none', reason: null } };
}

function collectWitnesses(beh) {
  const out = [];
  for (const sc of beh.testIr?.scenarios ?? []) {
    for (const ex of sc.examples ?? []) {
      if (ex.witness) out.push({ ex, sc, w: ex.witness, variant: 'primary' });
      if (ex.secondaryWitness) out.push({ ex, sc, w: ex.secondaryWitness, variant: 'secondary' });
      for (const bw of ex.boundaryWitnesses ?? []) {
        out.push({ ex, sc, w: bw, variant: 'boundary' });
      }
    }
  }
  return out;
}

function samePostValue(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-9;
  if (typeof a === 'string' && typeof b === 'string' && !Number.isNaN(Number(a)) && !Number.isNaN(Number(b))) {
    return Math.abs(Number(a) - Number(b)) < 1e-9;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

export function buildMetamorphicPairs() {
  const baseDomainYaml = (aggName, extraState = '', extraParams = '', extraRuleRefs = '') => `
system: metasys
context: meta
aggregates:
  - name: ${aggName}
    aliases: [agg, state]
    stateFields:
      - minAmt: Int = 1
      - maxAmt: Int = 50
      - usedAmt: Int = 0
      - capAmt: Int = 200
${extraState}
    commands:
      - name: Exec
        parameters:
          - amt: Int
${extraParams}
        produces: [Executed]
    events:
      - name: Executed
        fields:
          - amt: Int
    ruleRefs:
      R_BAD: "invalid request"
${extraRuleRefs}
`;

  return [
    // 1. De Morgan + Double Negation
    {
      name: 'meta-demorgan-double-neg',
      layer: 'domain',
      pkg: 'example.metademorgan',
      specA: {
        yaml: baseDomainYaml('MetaDeMorgan', '      - active: Bool = true', '          - bonus: Int'),
        domainEars: `
slice MetaDeMorgan.Exec
axioms:
  [AX_1] ALWAYS agg.minAmt <= agg.maxAmt
  [AX_2] ALWAYS agg.usedAmt <= agg.capAmt
rules:
  [R_BAD] IF amt <= 0 or bonus >= 100 or agg.active == false or agg.usedAmt + amt > agg.capAmt THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt > 0 and bonus < 100 and agg.active == true and agg.usedAmt + amt <= agg.capAmt
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
      specB: {
        yaml: baseDomainYaml('MetaDeMorgan', '      - active: Bool = true', '          - bonus: Int'),
        domainEars: `
slice MetaDeMorgan.Exec
axioms:
  [AX_1] ALWAYS agg.minAmt <= agg.maxAmt
  [AX_2] ALWAYS agg.usedAmt <= agg.capAmt
rules:
  [R_BAD] IF not (amt > 0 and bonus < 100 and agg.active == true and agg.usedAmt + amt <= agg.capAmt) THEN SHALL reject request with R_BAD
  [R_OK]  WHILE not (not (amt > 0 and bonus < 100)) and not (agg.active == false) and not (agg.usedAmt + amt > agg.capAmt)
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = amt + agg.usedAmt
`,
      },
    },

    // 2. Comparison Flipping & Commutative Arithmetic
    {
      name: 'meta-cmp-flip-commute',
      layer: 'domain',
      pkg: 'example.metacmpflip',
      specA: {
        yaml: baseDomainYaml('MetaCmpFlip'),
        domainEars: `
slice MetaCmpFlip.Exec
axioms:
  [AX_1] ALWAYS agg.minAmt <= agg.maxAmt
  [AX_2] ALWAYS agg.usedAmt <= agg.capAmt
rules:
  [R_BAD] IF amt < agg.minAmt or amt > agg.maxAmt or agg.usedAmt + amt > agg.capAmt THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt >= agg.minAmt and amt <= agg.maxAmt and agg.usedAmt + amt <= agg.capAmt
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
      specB: {
        yaml: baseDomainYaml('MetaCmpFlip'),
        domainEars: `
slice MetaCmpFlip.Exec
axioms:
  [AX_1] ALWAYS agg.maxAmt >= agg.minAmt
  [AX_2] ALWAYS agg.capAmt >= agg.usedAmt
rules:
  [R_BAD] IF agg.minAmt > amt or agg.maxAmt < amt or agg.capAmt < amt + agg.usedAmt THEN SHALL reject request with R_BAD
  [R_OK]  WHILE agg.minAmt <= amt and agg.maxAmt >= amt and agg.capAmt >= amt + agg.usedAmt
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = amt + agg.usedAmt
`,
      },
    },

    // 3. Closed & Open Intervals <-> Explicit Bound Inequalities
    {
      name: 'meta-interval-vs-conj',
      layer: 'domain',
      pkg: 'example.metaivconj',
      specA: {
        yaml: baseDomainYaml('MetaIvConj', '', '          - bonus: Int'),
        domainEars: `
slice MetaIvConj.Exec
axioms:
  [AX_1] ALWAYS agg.minAmt <= agg.maxAmt
rules:
  [R_BAD] IF not (amt in [agg.minAmt..agg.maxAmt]) or not (bonus in (0..100)) THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt in [agg.minAmt..agg.maxAmt] and bonus in (0..100)
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
      specB: {
        yaml: baseDomainYaml('MetaIvConj', '', '          - bonus: Int'),
        domainEars: `
slice MetaIvConj.Exec
axioms:
  [AX_1] ALWAYS agg.minAmt <= agg.maxAmt
rules:
  [R_BAD] IF amt < agg.minAmt or amt > agg.maxAmt or bonus <= 0 or bonus >= 100 THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt >= agg.minAmt and amt <= agg.maxAmt and bonus > 0 and bonus < 100
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
    },

    // 4. Quantifier Duality: not (forall x in seq: P(x)) <-> exists x in seq: not P(x)
    {
      name: 'meta-quantifier-duality',
      layer: 'domain',
      pkg: 'example.metaquant',
      specA: {
        yaml: baseDomainYaml('MetaQuant', '      - scores: Seq[Int] = []'),
        domainEars: `
slice MetaQuant.Exec
rules:
  [R_BAD] IF amt <= 0 or not (forall s in agg.scores: s >= 0) THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt > 0 and (forall s in agg.scores: s >= 0)
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
      specB: {
        yaml: baseDomainYaml('MetaQuant', '      - scores: Seq[Int] = []'),
        domainEars: `
slice MetaQuant.Exec
rules:
  [R_BAD] IF amt <= 0 or (exists s in agg.scores: s < 0) THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt > 0 and not (exists s in agg.scores: s < 0)
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
    },

    // 5. Emptiness <-> Length Duality
    {
      name: 'meta-emptiness-vs-len',
      layer: 'domain',
      pkg: 'example.metaempty',
      specA: {
        yaml: baseDomainYaml('MetaEmpty', '      - tags: Seq[String] = []'),
        domainEars: `
slice MetaEmpty.Exec
rules:
  [R_BAD] IF amt <= 0 or agg.tags is empty THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt > 0 and agg.tags is not empty
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
      specB: {
        yaml: baseDomainYaml('MetaEmpty', '      - tags: Seq[String] = []'),
        domainEars: `
slice MetaEmpty.Exec
rules:
  [R_BAD] IF amt <= 0 or len(agg.tags) == 0 THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt > 0 and len(agg.tags) > 0
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
    },

    // 5b. Map Emptiness <-> Length Duality
    {
      name: 'meta-map-emptiness-vs-len',
      layer: 'domain',
      pkg: 'example.metamapempty',
      specA: {
        yaml: baseDomainYaml('MetaMapEmpty', '      - kv: Map[String, Int] = {}'),
        domainEars: `
slice MetaMapEmpty.Exec
rules:
  [R_BAD] IF amt <= 0 or agg.kv is empty THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt > 0 and agg.kv is not empty
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
      specB: {
        yaml: baseDomainYaml('MetaMapEmpty', '      - kv: Map[String, Int] = {}'),
        domainEars: `
slice MetaMapEmpty.Exec
rules:
  [R_BAD] IF amt <= 0 or len(agg.kv) == 0 THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt > 0 and len(agg.kv) > 0
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
    },

    // 6. Set Membership <-> Explicit Disjunction
    {
      name: 'meta-set-in-vs-or',
      layer: 'domain',
      pkg: 'example.metasetin',
      specA: {
        yaml: baseDomainYaml('MetaSetIn', '      - status: String = "active"'),
        domainEars: `
slice MetaSetIn.Exec
rules:
  [R_BAD] IF amt <= 0 or agg.status in {"blocked", "frozen"} THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt > 0 and not (agg.status in {"blocked", "frozen"})
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
      specB: {
        yaml: baseDomainYaml('MetaSetIn', '      - status: String = "active"'),
        domainEars: `
slice MetaSetIn.Exec
rules:
  [R_BAD] IF amt <= 0 or agg.status == "blocked" or agg.status == "frozen" THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt > 0 and agg.status != "blocked" and agg.status != "frozen"
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
    },

    // 7. Disjunctive Rule Splitting <-> Merged Rule (same rejection reason code)
    {
      name: 'meta-rule-split-merge',
      layer: 'domain',
      pkg: 'example.metasplit',
      specA: {
        yaml: baseDomainYaml('MetaSplit'),
        domainEars: `
slice MetaSplit.Exec
axioms:
  [AX_1] ALWAYS agg.usedAmt <= agg.capAmt
rules:
  [R_BAD] IF amt <= 0 or agg.usedAmt + amt > agg.capAmt THEN SHALL reject request with R_BAD
  [R_OK]  WHILE amt > 0 and agg.usedAmt + amt <= agg.capAmt
          WHEN Exec SHALL emit Executed
          post:
            agg.usedAmt' = agg.usedAmt + amt
`,
      },
      specB: {
        yaml: baseDomainYaml('MetaSplit'),
        domainEars: `
slice MetaSplit.Exec
axioms:
  [AX_1] ALWAYS agg.usedAmt <= agg.capAmt
rules:
  [R_BAD_1] IF amt <= 0 THEN SHALL reject request with R_BAD
  [R_BAD_2] IF agg.usedAmt + amt > agg.capAmt THEN SHALL reject request with R_BAD
  [R_OK]    WHILE amt > 0 and agg.usedAmt + amt <= agg.capAmt
            WHEN Exec SHALL emit Executed
            post:
              agg.usedAmt' = agg.usedAmt + amt
`,
      },
    },

    // 8. Alpha-Renaming + Field Reordering on Decimal(scale=2)
    {
      name: 'meta-alpha-rename-decimal',
      layer: 'domain',
      pkg: 'example.metaalpha',
      stateMapAtoB: { balance: 'funds', ceiling: 'maxCap' },
      cmdMapAtoB: { delta: 'step' },
      specA: {
        yaml: `
system: metaalpha
context: alpha
exactTypes:
  - name: Money2
    form: decimal
    scale: 2
aggregates:
  - name: MetaAlpha
    aliases: [a, state]
    stateFields:
      - balance: Money2 = "0.00"
      - ceiling: Money2 = "100.00"
    commands:
      - name: Credit
        parameters:
          - delta: Money2
        produces: [Credited]
    events:
      - name: Credited
        fields:
          - delta: Money2
    ruleRefs:
      R_BAD: "credit out of bounds"
`,
        domainEars: `
slice MetaAlpha.Credit
axioms:
  [AX_1] ALWAYS a.balance <= a.ceiling
rules:
  [R_BAD] IF delta <= 0 or a.balance + delta > a.ceiling THEN SHALL reject request with R_BAD
  [R_OK]  WHILE delta > 0 and a.balance + delta <= a.ceiling
          WHEN Credit SHALL emit Credited
          post:
            a.balance' = a.balance + delta
`,
      },
      specB: {
        yaml: `
system: metaalpha
context: alpha
exactTypes:
  - name: Money2
    form: decimal
    scale: 2
aggregates:
  - name: MetaAlpha
    aliases: [acct, state]
    stateFields:
      - maxCap: Money2 = "100.00"
      - funds: Money2 = "0.00"
    commands:
      - name: Credit
        parameters:
          - step: Money2
        produces: [Credited]
    events:
      - name: Credited
        fields:
          - step: Money2
    ruleRefs:
      R_BAD: "credit out of bounds"
`,
        domainEars: `
slice MetaAlpha.Credit
axioms:
  [AX_1] ALWAYS acct.maxCap >= acct.funds
rules:
  [R_BAD] IF step <= 0 or acct.maxCap < step + acct.funds THEN SHALL reject request with R_BAD
  [R_OK]  WHILE step > 0 and acct.maxCap >= step + acct.funds
          WHEN Credit SHALL emit Credited
          post:
            acct.funds' = step + acct.funds
`,
      },
    },

    // 9. Application Story Layer De Morgan + Operand Swap
    {
      name: 'meta-story-demorgan-commute',
      layer: 'application',
      pkg: 'example.metastory',
      specA: {
        yaml: `
system: metastory
context: story
externContracts:
  - name: gateOpen
    kind: authz
    params: [actor: String]
    returns: Bool
  - name: isFrozen
    kind: state-query
    params: [actor: String]
    returns: Bool
ports:
  - name: MetaPort
    direction: inbound
    protocol: http
    operations:
      - name: submit
        parameters:
          - actor: String
          - amt: Int
responses:
  - name: MetaResp
    fields:
      - ok: Bool
aggregates:
  - name: MetaAgg
    aliases: [agg, state]
    stateFields:
      - total: Int = 0
    commands:
      - name: Add
        parameters:
          - amt: Int
        produces: [Added]
    events:
      - name: Added
        fields:
          - amt: Int
    ruleRefs:
      R_AMT: "amt must be positive"
stories:
  - name: MetaStory
    ports: [MetaPort]
    responses: [MetaResp]
`,
        domainEars: `
slice MetaAgg.Add
rules:
  [R_AMT] IF amt <= 0 or agg.total + amt > 1000 THEN SHALL reject request with R_AMT
  [R_OK]  WHILE amt > 0 and agg.total + amt <= 1000 WHEN Add SHALL emit Added
          post:
            agg.total' = agg.total + amt
`,
        appEars: `
story MetaStory layer application
where:
  extern gateOpen(actor)
  extern isFrozen(actor)
rules:
  [S_DENY] IF not gateOpen(actor) or isFrozen(actor) WHEN MetaPort.submit THEN SHALL reject request with UNAUTHORIZED
  [S_BAD]  IF amt <= 0 WHEN MetaPort.submit AND gateOpen(actor) and not isFrozen(actor) THEN SHALL reject request with BAD_INPUT
  [S_OK]   WHILE gateOpen(actor) and not isFrozen(actor) and amt > 0 WHEN MetaPort.submit
           SHALL dispatch MetaAgg.Add
             AND respond MetaResp with resp.ok == true
`,
      },
      specB: {
        yaml: `
system: metastory
context: story
externContracts:
  - name: gateOpen
    kind: authz
    params: [actor: String]
    returns: Bool
  - name: isFrozen
    kind: state-query
    params: [actor: String]
    returns: Bool
ports:
  - name: MetaPort
    direction: inbound
    protocol: http
    operations:
      - name: submit
        parameters:
          - actor: String
          - amt: Int
responses:
  - name: MetaResp
    fields:
      - ok: Bool
aggregates:
  - name: MetaAgg
    aliases: [agg, state]
    stateFields:
      - total: Int = 0
    commands:
      - name: Add
        parameters:
          - amt: Int
        produces: [Added]
    events:
      - name: Added
        fields:
          - amt: Int
    ruleRefs:
      R_AMT: "amt must be positive"
stories:
  - name: MetaStory
    ports: [MetaPort]
    responses: [MetaResp]
`,
        domainEars: `
slice MetaAgg.Add
rules:
  [R_AMT] IF 0 >= amt or 1000 < amt + agg.total THEN SHALL reject request with R_AMT
  [R_OK]  WHILE 0 < amt and 1000 >= amt + agg.total WHEN Add SHALL emit Added
          post:
            agg.total' = amt + agg.total
`,
        appEars: `
story MetaStory layer application
where:
  extern gateOpen(actor)
  extern isFrozen(actor)
rules:
  [S_DENY] IF not (gateOpen(actor) and not isFrozen(actor)) WHEN MetaPort.submit THEN SHALL reject request with UNAUTHORIZED
  [S_BAD]  IF 0 >= amt WHEN MetaPort.submit AND not isFrozen(actor) and gateOpen(actor) THEN SHALL reject request with BAD_INPUT
  [S_OK]   WHILE not isFrozen(actor) and gateOpen(actor) and 0 < amt WHEN MetaPort.submit
           SHALL dispatch MetaAgg.Add
             AND respond MetaResp with resp.ok == true
`,
      },
    },
  ];
}

function compileVariant(tmpDir, variant, compileCanonicalV2) {
  const structDir = path.join(tmpDir, 'structures');
  const domDir = path.join(tmpDir, 'behaviors', 'domain');
  fs.mkdirSync(structDir, { recursive: true });
  fs.mkdirSync(domDir, { recursive: true });
  fs.writeFileSync(path.join(structDir, 'model.yaml'), variant.yaml.trim() + '\n');
  fs.writeFileSync(path.join(domDir, 'domain.ears'), variant.domainEars.trim() + '\n');
  let specsPath = domDir;
  if (variant.appEars) {
    const appDir = path.join(tmpDir, 'behaviors', 'application');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'story.ears'), variant.appEars.trim() + '\n');
    specsPath = path.join(tmpDir, 'behaviors');
  }
  return compileCanonicalV2({
    structuresDir: structDir,
    specsPath,
    solver: 'z3',
    checkGaps: true,
    checkBilingual: false,
  });
}

export function runMetamorphicSuite({
  tmpBase,
  compileCanonicalV2,
  materializeDomainWitness,
  materializeApplicationWitness,
  evaluateDomainPostAssertions,
  evalExpr,
  verifyCodegenAndTests,
  stats,
}) {
  const pairs = buildMetamorphicPairs();
  const metaStats = {
    pairsTotal: pairs.length,
    pairsPassed: 0,
    crossWitnessesChecked: 0,
    postEquivalenceChecked: 0,
    divergences: [],
  };

  for (const pair of pairs) {
    const dirA = path.join(tmpBase, `${pair.name}-A`);
    const dirB = path.join(tmpBase, `${pair.name}-B`);
    const tagA = `meta[${pair.name}:A]`;
    const tagB = `meta[${pair.name}:B]`;

    let resA;
    let resB;
    try {
      resA = compileVariant(dirA, pair.specA, compileCanonicalV2);
      resB = compileVariant(dirB, pair.specB, compileCanonicalV2);
    } catch (err) {
      stats.compiledFail += 1;
      stats.codegenCrashes.push({ caseTag: `meta[${pair.name}]`, stage: 'compile', error: err.message });
      continue;
    }

    if (!resA.passed || !resB.passed) {
      stats.compiledFail += 1;
      if (!resA.passed) {
        stats.solverErrors.push({
          caseTag: tagA,
          diagnostics: (resA.diagnostics ?? []).map(d => `${d.code}:${d.message}`),
        });
      }
      if (!resB.passed) {
        stats.solverErrors.push({
          caseTag: tagB,
          diagnostics: (resB.diagnostics ?? []).map(d => `${d.code}:${d.message}`),
        });
      }
      continue;
    }
    stats.compiledPass += 2;

    const canA = resA.canonical;
    const canB = resB.canonical;
    const stateMapBtoA = invertMap(pair.stateMapAtoB);
    const cmdMapBtoA = invertMap(pair.cmdMapAtoB);
    let pairFailed = false;

    if (pair.layer === 'domain') {
      const aggA = canA.structures.aggregates[0];
      const cmdA = aggA.commands[0];
      const behA = canA.behaviors[0];
      const aggB = canB.structures.aggregates[0];
      const cmdB = aggB.commands[0];
      const behB = canB.behaviors[0];

      const checkDirection = (srcLabel, srcAgg, srcCmd, srcBeh, dstAgg, dstCmd, dstBeh, stateMap, cmdMap) => {
        for (const { ex, w, variant } of collectWitnesses(srcBeh)) {
          metaStats.crossWitnessesChecked += 1;
          stats.domainWitnessChecked += 1;
          const matSrc = materializeDomainWitness(srcAgg, srcCmd, w);
          const matDst = {
            state: mapObjectKeys(matSrc.state, stateMap),
            command: mapObjectKeys(matSrc.command, cmdMap),
          };
          const vSrc = evaluateDomainVerdict(srcBeh, srcAgg, matSrc, w, evalExpr);
          const vDst = evaluateDomainVerdict(dstBeh, dstAgg, matDst, w, evalExpr);

          if (vSrc.ruleId !== ex.ruleId) {
            pairFailed = true;
            metaStats.divergences.push({
              pair: pair.name,
              direction: srcLabel,
              variant,
              issue: 'source-witness-mismatch',
              expectedRule: ex.ruleId,
              actualRule: vSrc.ruleId,
              matSrc,
            });
            continue;
          }
          if (vSrc.outcome.kind !== vDst.outcome.kind || vSrc.outcome.reason !== vDst.outcome.reason) {
            pairFailed = true;
            metaStats.divergences.push({
              pair: pair.name,
              direction: srcLabel,
              variant,
              issue: 'metamorphic-verdict-divergence',
              srcVerdict: vSrc,
              dstVerdict: vDst,
              matSrc,
              matDst,
            });
            continue;
          }
          // Check post-state equivalence when both accept and have post assertions
          if (vSrc.outcome.kind === 'emit' && Array.isArray(ex.post) && ex.post.length > 0) {
            const dstEx = (dstBeh.testIr?.scenarios ?? [])
              .flatMap(s => s.examples ?? [])
              .find(e => e.ruleId === vDst.ruleId && Array.isArray(e.post) && e.post.length > 0);
            if (dstEx) {
              metaStats.postEquivalenceChecked += 1;
              const postSrc = evaluateDomainPostAssertions(srcAgg, srcCmd, ex.post, matSrc);
              const postDst = evaluateDomainPostAssertions(dstAgg, dstCmd, dstEx.post, matDst);
              const dstByField = new Map(postDst.map(p => [p.field, p.expected]));
              for (const ps of postSrc) {
                const mappedField = stateMap?.[ps.field] ?? ps.field;
                if (dstByField.has(mappedField) && !samePostValue(ps.expected, dstByField.get(mappedField))) {
                  pairFailed = true;
                  metaStats.divergences.push({
                    pair: pair.name,
                    direction: srcLabel,
                    variant,
                    issue: 'metamorphic-post-divergence',
                    field: ps.field,
                    mappedField,
                    srcExpected: ps.expected,
                    dstExpected: dstByField.get(mappedField),
                  });
                }
              }
            }
          }
        }
      };

      checkDirection('A->B', aggA, cmdA, behA, aggB, cmdB, behB, pair.stateMapAtoB, pair.cmdMapAtoB);
      checkDirection('B->A', aggB, cmdB, behB, aggA, cmdA, behA, stateMapBtoA, cmdMapBtoA);
    } else if (pair.layer === 'application') {
      const appA = canA.behaviors.find(b => b.layer === 'application');
      const appB = canB.behaviors.find(b => b.layer === 'application');
      if (appA && appB) {
        const checkAppDir = (srcLabel, srcCan, srcApp, dstApp) => {
          for (const { ex, sc, w, variant } of collectWitnesses(srcApp)) {
            metaStats.crossWitnessesChecked += 1;
            stats.appWitnessChecked += 1;
            const mat = materializeApplicationWitness(w, {
              canonicalV2: srcCan,
              behavior: srcApp,
              command: sc.command,
              example: ex,
            });
            const vSrc = evaluateAppVerdict(srcApp, mat, w, evalExpr);
            const vDst = evaluateAppVerdict(dstApp, mat, w, evalExpr);
            if (vSrc.ruleId !== ex.ruleId) {
              pairFailed = true;
              metaStats.divergences.push({
                pair: pair.name,
                direction: srcLabel,
                variant,
                issue: 'app-source-witness-mismatch',
                expectedRule: ex.ruleId,
                actualRule: vSrc.ruleId,
                mat,
              });
            } else if (vSrc.outcome.kind !== vDst.outcome.kind || vSrc.outcome.reason !== vDst.outcome.reason) {
              pairFailed = true;
              metaStats.divergences.push({
                pair: pair.name,
                direction: srcLabel,
                variant,
                issue: 'app-metamorphic-verdict-divergence',
                srcVerdict: vSrc,
                dstVerdict: vDst,
                mat,
              });
            }
          }
        };
        checkAppDir('A->B', canA, appA, appB);
        checkAppDir('B->A', canB, appB, appA);
      }
    }

    try {
      verifyCodegenAndTests(canA, path.join(dirA, 'out'), `${pair.pkg}.va`, tagA);
      verifyCodegenAndTests(canB, path.join(dirB, 'out'), `${pair.pkg}.vb`, tagB);
    } catch (err) {
      pairFailed = true;
      stats.codegenCrashes.push({ caseTag: `meta[${pair.name}]`, stage: 'codegen/emit-tests', error: err.message });
    }

    if (!pairFailed) metaStats.pairsPassed += 1;
  }

  return metaStats;
}
