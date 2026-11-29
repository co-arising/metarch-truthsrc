#!/usr/bin/env node
// Multi-Step Stateful Trace Cross-Runtime Differential Fuzzer for metarch-truthsrc.
//
// For each multi-command aggregate:
//   1. Compiles structures + all domain *.ears slices with `compileCanonicalV2` (Z3 + BMC + gap check).
//   2. Generates production Scala code (`*Entity.scala`, `*Rules.scala`, `*EventHandler.scala`, `*Axioms.scala`).
//   3. Synthesizes a deterministic pseudo-random multi-step command trace (N seeds x M steps) and
//      executes EVERY step on:
//        (A) Independent JS Reference State Machine (directly interpreting canonical AST guards + post:)
//        (B) Real compiled Scala 2.13 bytecode on JVM (`Rules.apply` + `EventHandler.apply` + `Axioms.checkAxioms` + `Axioms.replay`)
//   4. Diffs every single step's verdict (accept/reject + error code), full post-state, axiom checks,
//      and end-to-end event replay equality (`Axioms.replay(initial, events) == finalState`).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { compileCanonicalV2 } = await import(path.join(ROOT, 'lib/v2/compiler.mjs'));
const { generateScalaCqrsPlayServiceV2 } = await import(path.join(ROOT, 'generators/scala-cqrs-play-service-v2/generate.mjs'));
const { detectScalaToolchain, resolveScalaTestClasspath } = await import(path.join(ROOT, 'lib/v2/verify-gate.mjs'));

const cliArgs = process.argv.slice(2);
const STRICT = cliArgs.includes('--strict');
const readArg = flag => {
  const idx = cliArgs.indexOf(flag);
  return idx >= 0 && idx + 1 < cliArgs.length ? cliArgs[idx + 1] : null;
};
const SEEDS = Number(readArg('--seeds') ?? 10);
const STEPS = Number(readArg('--steps') ?? 30);
const SCALA_CP_ARG = readArg('--scala-classpath');

// Deterministic Mulberry32 PRNG
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];
const randInt = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));

// ---------------------------------------------------------------------------
// 3 Multi-Command Stateful Aggregate Models + Independent JS Reference Oracles
// ---------------------------------------------------------------------------

function buildStatefulModels() {
  return [
    // Model 1: AccountLedger — Decimal(scale=2), Map[String, Decimal], Bool, Optional[String], 4 commands, 3 axioms
    {
      name: 'AccountLedger',
      pkg: 'example.trace.ledger',
      yaml: `
system: traceledger
context: core
exactTypes:
  - name: Money2
    form: decimal
    scale: 2
aggregates:
  - name: AccountLedger
    aliases: [a, state]
    stateFields:
      - balance: Money2 = "0.00"
      - limit: Money2 = "500.00"
      - buckets: Map[String, Money2] = {}
      - frozen: Bool = false
      - freezeReason: Optional[String]
      - txCount: Int = 0
    commands:
      - name: Deposit
        parameters:
          - amt: Money2
          - bucket: String
        produces: [Deposited]
      - name: Withdraw
        parameters:
          - amt: Money2
          - bucket: String
        produces: [Withdrawn]
      - name: Freeze
        parameters:
          - reason: String
        produces: [Frozen]
      - name: Unfreeze
        parameters:
          - note: String
        produces: [Unfrozen]
    events:
      - name: Deposited
        fields:
          - amt: Money2
          - bucket: String
      - name: Withdrawn
        fields:
          - amt: Money2
          - bucket: String
      - name: Frozen
        fields:
          - reason: String
      - name: Unfrozen
        fields:
          - note: String
    ruleRefs:
      R_FROZEN: "account is frozen"
      R_AMT: "positive amount required"
      R_BUCKET: "bucket required"
      R_LIMIT: "exceeds account limit"
      R_NSF: "insufficient balance or bucket funds"
      R_ALREADY_FROZEN: "already frozen"
      R_REASON: "reason required"
      R_NOT_FROZEN: "not frozen"
      R_NOTE: "note required"
`,
      earsFiles: {
        'deposit.ears': `
slice AccountLedger.Deposit
axioms:
  [AX_NONNEG] ALWAYS a.balance >= 0
  [AX_LIMIT]  ALWAYS a.balance <= a.limit
  [AX_BKT]    ALWAYS a.buckets[bucket] >= 0
rules:
  [R_FROZEN] IF a.frozen == true THEN SHALL reject request with R_FROZEN
  [R_AMT]    IF amt <= 0 THEN SHALL reject request with R_AMT
  [R_BUCKET] IF bucket is empty THEN SHALL reject request with R_BUCKET
  [R_LIMIT]  IF a.balance + amt > a.limit THEN SHALL reject request with R_LIMIT
  [R_OK]     WHILE a.frozen == false and amt > 0 and bucket is not empty and a.balance + amt <= a.limit
             WHEN Deposit SHALL emit Deposited
             post:
               a.balance' = a.balance + amt
               a.buckets'[bucket] = a.buckets[bucket] + amt
               a.txCount' = a.txCount + 1
`,
        'withdraw.ears': `
slice AccountLedger.Withdraw
rules:
  [R_FROZEN] IF a.frozen == true THEN SHALL reject request with R_FROZEN
  [R_AMT]    IF amt <= 0 THEN SHALL reject request with R_AMT
  [R_BUCKET] IF bucket is empty THEN SHALL reject request with R_BUCKET
  [R_NSF]    IF amt > a.balance or amt > a.buckets[bucket] THEN SHALL reject request with R_NSF
  [R_OK]     WHILE a.frozen == false and amt > 0 and bucket is not empty and amt <= a.balance and amt <= a.buckets[bucket]
             WHEN Withdraw SHALL emit Withdrawn
             post:
               a.balance' = a.balance - amt
               a.buckets'[bucket] = a.buckets[bucket] - amt
               a.txCount' = a.txCount + 1
`,
        'freeze.ears': `
slice AccountLedger.Freeze
rules:
  [R_ALREADY_FROZEN] IF a.frozen == true THEN SHALL reject request with R_ALREADY_FROZEN
  [R_REASON]         IF reason is empty THEN SHALL reject request with R_REASON
  [R_OK]             WHILE a.frozen == false and reason is not empty
                     WHEN Freeze SHALL emit Frozen
                     post:
                       a.frozen' = true
                       a.freezeReason' = reason
                       a.txCount' = a.txCount + 1
`,
        'unfreeze.ears': `
slice AccountLedger.Unfreeze
rules:
  [R_NOT_FROZEN] IF a.frozen == false THEN SHALL reject request with R_NOT_FROZEN
  [R_NOTE]       IF note is empty THEN SHALL reject request with R_NOTE
  [R_OK]         WHILE a.frozen == true and note is not empty
                 WHEN Unfreeze SHALL emit Unfrozen
                 post:
                   a.frozen' = false
                   a.freezeReason' = none
                   a.txCount' = a.txCount + 1
`,
      },
      initialState: () => ({
        balanceCents: 0,
        limitCents: 50000,
        buckets: {},
        frozen: false,
        freezeReason: null,
        txCount: 0,
      }),
      genCommand: (rng, st) => {
        const roll = rng();
        const buckets = ['main', 'savings', 'escrow', ''];
        if (roll < 0.40) {
          const amtCents = pick(rng, [-500, 0, 125, 2500, 10000, 35000, 60000]);
          return { cmd: 'Deposit', amtCents, bucket: pick(rng, buckets) };
        }
        if (roll < 0.75) {
          const existing = Object.keys(st.buckets);
          const b = existing.length > 0 && rng() < 0.75 ? pick(rng, existing) : pick(rng, buckets);
          const amtCents = pick(rng, [-100, 0, 50, 125, 1000, 5000, 20000]);
          return { cmd: 'Withdraw', amtCents, bucket: b };
        }
        if (roll < 0.88) {
          return { cmd: 'Freeze', reason: pick(rng, ['risk', 'audit', '']) };
        }
        return { cmd: 'Unfreeze', note: pick(rng, ['cleared', 'verified', '']) };
      },
      jsStep: (st, step) => {
        const next = { ...st, buckets: { ...st.buckets } };
        if (step.cmd === 'Deposit') {
          if (st.frozen) return { ok: false, code: 'R_FROZEN', next: st };
          if (step.amtCents <= 0) return { ok: false, code: 'R_AMT', next: st };
          if (!step.bucket) return { ok: false, code: 'R_BUCKET', next: st };
          if (st.balanceCents + step.amtCents > st.limitCents) return { ok: false, code: 'R_LIMIT', next: st };
          next.balanceCents += step.amtCents;
          next.buckets[step.bucket] = (next.buckets[step.bucket] ?? 0) + step.amtCents;
          next.txCount += 1;
          return { ok: true, event: 'Deposited', next };
        }
        if (step.cmd === 'Withdraw') {
          if (st.frozen) return { ok: false, code: 'R_FROZEN', next: st };
          if (step.amtCents <= 0) return { ok: false, code: 'R_AMT', next: st };
          if (!step.bucket) return { ok: false, code: 'R_BUCKET', next: st };
          const curB = st.buckets[step.bucket] ?? 0;
          if (step.amtCents > st.balanceCents || step.amtCents > curB) return { ok: false, code: 'R_NSF', next: st };
          next.balanceCents -= step.amtCents;
          next.buckets[step.bucket] = curB - step.amtCents;
          next.txCount += 1;
          return { ok: true, event: 'Withdrawn', next };
        }
        if (step.cmd === 'Freeze') {
          if (st.frozen) return { ok: false, code: 'R_ALREADY_FROZEN', next: st };
          if (!step.reason) return { ok: false, code: 'R_REASON', next: st };
          next.frozen = true;
          next.freezeReason = step.reason;
          next.txCount += 1;
          return { ok: true, event: 'Frozen', next };
        }
        if (step.cmd === 'Unfreeze') {
          if (!st.frozen) return { ok: false, code: 'R_NOT_FROZEN', next: st };
          if (!step.note) return { ok: false, code: 'R_NOTE', next: st };
          next.frozen = false;
          next.freezeReason = null;
          next.txCount += 1;
          return { ok: true, event: 'Unfrozen', next };
        }
        throw new Error(`Unknown cmd ${step.cmd}`);
      },
      formatJsState: st => {
        const bEntries = Object.keys(st.buckets).sort().map(k => `${k}=${(st.buckets[k] / 100).toFixed(2)}`).join(',');
        return `bal=${(st.balanceCents / 100).toFixed(2)}|frz=${st.frozen}|rsn=${st.freezeReason ?? 'NONE'}|tx=${st.txCount}|bkt={${bEntries}}`;
      },
      scalaInitialExpr: () =>
        'AccountLedgerEntity.State(balance = BigDecimal("0.00"), limit = BigDecimal("500.00"), buckets = Map.empty[String, BigDecimal], frozen = false, freezeReason = None, txCount = 0L)',
      scalaFormatState: `def fmtState(s: AccountLedgerEntity.State): String = {
      val bkt = s.buckets.toSeq.sortBy(_._1).map { case (k, v) => s"$k=\${v.setScale(2)}" }.mkString(",")
      s"bal=\${s.balance.setScale(2)}|frz=\${s.frozen}|rsn=\${s.freezeReason.getOrElse("NONE")}|tx=\${s.txCount}|bkt={$bkt}"
    }`,
      scalaStepExpr: step => {
        if (step.cmd === 'Deposit') {
          const d = (step.amtCents / 100).toFixed(2);
          return `new AccountLedgerRules.DepositRule(AccountLedgerComputations.Noop).apply(cur, AccountLedgerRuleParams.DepositParams(amt = BigDecimal(${JSON.stringify(d)}), bucket = ${JSON.stringify(step.bucket)}))`;
        }
        if (step.cmd === 'Withdraw') {
          const d = (step.amtCents / 100).toFixed(2);
          return `new AccountLedgerRules.WithdrawRule(AccountLedgerComputations.Noop).apply(cur, AccountLedgerRuleParams.WithdrawParams(amt = BigDecimal(${JSON.stringify(d)}), bucket = ${JSON.stringify(step.bucket)}))`;
        }
        if (step.cmd === 'Freeze') {
          return `new AccountLedgerRules.FreezeRule(AccountLedgerComputations.Noop).apply(cur, AccountLedgerRuleParams.FreezeParams(reason = ${JSON.stringify(step.reason)}))`;
        }
        return `new AccountLedgerRules.UnfreezeRule(AccountLedgerComputations.Noop).apply(cur, AccountLedgerRuleParams.UnfreezeParams(note = ${JSON.stringify(step.note)}))`;
      },
    },

    // Model 2: OrderBook — unit-decimal Money(CNY/USD), Optional[Record] subfield copy, Record eq, 3 commands
    {
      name: 'OrderBook',
      pkg: 'example.trace.orderbook',
      yaml: `
system: traceorderbook
context: core
exactTypes:
  - name: Money
    form: unit-decimal
    scale: 2
    amountField: amount
    unitField: currency
    units: [CNY, USD]
valueObjects:
  - name: OwnerTag
    fields:
      - owner: String
      - tier: Int
aggregates:
  - name: OrderBook
    aliases: [o, state]
    stateFields:
      - status: String = "OPEN"
      - balance: Money
      - maxCap: Money
      - meta: Optional[OwnerTag]
      - revisions: Int = 0
    commands:
      - name: TopUp
        parameters:
          - amt: Money
        produces: [ToppedUp]
      - name: AssignMeta
        parameters:
          - nextOwner: String
          - nextTier: Int
        produces: [MetaAssigned]
      - name: RenameOwner
        parameters:
          - nextOwner: String
        produces: [OwnerRenamed]
      - name: CloseBook
        parameters:
          - reason: String
        produces: [BookClosed]
    events:
      - name: ToppedUp
        fields:
          - amt: Money
      - name: MetaAssigned
        fields:
          - nextOwner: String
          - nextTier: Int
      - name: OwnerRenamed
        fields:
          - nextOwner: String
      - name: BookClosed
        fields:
          - reason: String
    ruleRefs:
      R_CLOSED: "book is closed"
      R_AMT: "positive amount"
      R_CUR: "currency mismatch"
      R_CAP: "exceeds cap"
      R_OWNER: "owner required"
      R_TIER: "tier must be >= 1"
      R_NO_META: "meta must be set before rename"
      R_REASON: "close reason required"
`,
      earsFiles: {
        'topup.ears': `
slice OrderBook.TopUp
axioms:
  [AX_CAP] ALWAYS o.balance.amount <= o.maxCap.amount
  [AX_REV] ALWAYS o.revisions >= 0
rules:
  [R_CLOSED] IF o.status == "CLOSED" THEN SHALL reject request with R_CLOSED
  [R_AMT]    IF amt.amount <= 0 THEN SHALL reject request with R_AMT
  [R_CUR]    IF amt.currency != o.balance.currency THEN SHALL reject request with R_CUR
  [R_CAP]    IF o.balance.amount + amt.amount > o.maxCap.amount THEN SHALL reject request with R_CAP
  [R_OK]     WHILE o.status != "CLOSED" and amt.amount > 0 and amt.currency == o.balance.currency and o.balance.amount + amt.amount <= o.maxCap.amount
             WHEN TopUp SHALL emit ToppedUp
             post:
               o.balance.amount' = o.balance.amount + amt.amount
               o.revisions' = o.revisions + 1
`,
        'assign.ears': `
slice OrderBook.AssignMeta
rules:
  [R_CLOSED] IF o.status == "CLOSED" THEN SHALL reject request with R_CLOSED
  [R_OWNER]  IF nextOwner is empty THEN SHALL reject request with R_OWNER
  [R_TIER]   IF nextTier < 1 THEN SHALL reject request with R_TIER
  [R_OK]     WHILE o.status != "CLOSED" and nextOwner is not empty and nextTier >= 1
             WHEN AssignMeta SHALL emit MetaAssigned
             post:
               o.revisions' = o.revisions + nextTier
`,
        'rename.ears': `
slice OrderBook.RenameOwner
rules:
  [R_CLOSED]  IF o.status == "CLOSED" THEN SHALL reject request with R_CLOSED
  [R_NO_META] IF o.meta == none THEN SHALL reject request with R_NO_META
  [R_OWNER]   IF nextOwner is empty THEN SHALL reject request with R_OWNER
  [R_OK]      WHILE o.status != "CLOSED" and o.meta != none and nextOwner is not empty
              WHEN RenameOwner SHALL emit OwnerRenamed
              post:
                o.meta.owner' = nextOwner
                o.revisions' = o.revisions + 1
`,
        'close.ears': `
slice OrderBook.CloseBook
rules:
  [R_CLOSED] IF o.status == "CLOSED" THEN SHALL reject request with R_CLOSED
  [R_REASON] IF reason is empty THEN SHALL reject request with R_REASON
  [R_OK]     WHILE o.status != "CLOSED" and reason is not empty
             WHEN CloseBook SHALL emit BookClosed
             post:
               o.status' = "CLOSED"
               o.meta' = none
               o.revisions' = o.revisions + 1
`,
      },
      initialState: () => ({
        status: 'OPEN',
        balanceCents: 0,
        currency: 'CNY',
        maxCapCents: 30000,
        meta: { owner: 'alice', tier: 1 },
        revisions: 0,
      }),
      genCommand: (rng) => {
        const roll = rng();
        if (roll < 0.45) {
          return { cmd: 'TopUp', amtCents: pick(rng, [-100, 0, 250, 5000, 12000, 25000]), currency: pick(rng, ['CNY', 'CNY', 'USD']) };
        }
        if (roll < 0.70) {
          return { cmd: 'RenameOwner', nextOwner: pick(rng, ['bob', 'carol', '']) };
        }
        if (roll < 0.90) {
          return { cmd: 'AssignMeta', nextOwner: pick(rng, ['dave', '']), nextTier: pick(rng, [0, 1, 3]) };
        }
        return { cmd: 'CloseBook', reason: pick(rng, ['done', '']) };
      },
      jsStep: (st, step) => {
        const next = { ...st, meta: st.meta ? { ...st.meta } : null };
        if (step.cmd === 'TopUp') {
          if (st.status === 'CLOSED') return { ok: false, code: 'R_CLOSED', next: st };
          if (step.amtCents <= 0) return { ok: false, code: 'R_AMT', next: st };
          if (step.currency !== st.currency) return { ok: false, code: 'R_CUR', next: st };
          if (st.balanceCents + step.amtCents > st.maxCapCents) return { ok: false, code: 'R_CAP', next: st };
          next.balanceCents += step.amtCents;
          next.revisions += 1;
          return { ok: true, event: 'ToppedUp', next };
        }
        if (step.cmd === 'AssignMeta') {
          if (st.status === 'CLOSED') return { ok: false, code: 'R_CLOSED', next: st };
          if (!step.nextOwner) return { ok: false, code: 'R_OWNER', next: st };
          if (step.nextTier < 1) return { ok: false, code: 'R_TIER', next: st };
          next.revisions += step.nextTier;
          return { ok: true, event: 'MetaAssigned', next };
        }
        if (step.cmd === 'RenameOwner') {
          if (st.status === 'CLOSED') return { ok: false, code: 'R_CLOSED', next: st };
          if (!st.meta) return { ok: false, code: 'R_NO_META', next: st };
          if (!step.nextOwner) return { ok: false, code: 'R_OWNER', next: st };
          next.meta.owner = step.nextOwner;
          next.revisions += 1;
          return { ok: true, event: 'OwnerRenamed', next };
        }
        if (step.cmd === 'CloseBook') {
          if (st.status === 'CLOSED') return { ok: false, code: 'R_CLOSED', next: st };
          if (!step.reason) return { ok: false, code: 'R_REASON', next: st };
          next.status = 'CLOSED';
          next.meta = null;
          next.revisions += 1;
          return { ok: true, event: 'BookClosed', next };
        }
        throw new Error(`Unknown cmd ${step.cmd}`);
      },
      formatJsState: st =>
        `st=${st.status}|bal=${(st.balanceCents / 100).toFixed(2)}:${st.currency}|meta=${st.meta ? `${st.meta.owner}#${st.meta.tier}` : 'NONE'}|rev=${st.revisions}`,
      scalaInitialExpr: () =>
        'OrderBookEntity.State(status = "OPEN", balance = Money.create(BigDecimal("0.00"), "CNY").getOrElse(Money.Zero), maxCap = Money.create(BigDecimal("300.00"), "CNY").getOrElse(Money.Zero), meta = Some(OwnerTag("alice", 1L)), revisions = 0L)',
      scalaFormatState: `def fmtState(s: OrderBookEntity.State): String = {
      val m = s.meta.map(t => s"\${t.owner}#\${t.tier}").getOrElse("NONE")
      s"st=\${s.status}|bal=\${s.balance.amount.setScale(2)}:\${s.balance.currency}|meta=$m|rev=\${s.revisions}"
    }`,
      scalaStepExpr: step => {
        if (step.cmd === 'TopUp') {
          const d = (step.amtCents / 100).toFixed(2);
          return `new OrderBookRules.TopUpRule(OrderBookComputations.Noop).apply(cur, OrderBookRuleParams.TopUpParams(amt = Money.create(BigDecimal(${JSON.stringify(d)}), ${JSON.stringify(step.currency)}).getOrElse(Money.Zero)))`;
        }
        if (step.cmd === 'AssignMeta') {
          return `new OrderBookRules.AssignMetaRule(OrderBookComputations.Noop).apply(cur, OrderBookRuleParams.AssignMetaParams(nextOwner = ${JSON.stringify(step.nextOwner)}, nextTier = ${step.nextTier}L))`;
        }
        if (step.cmd === 'RenameOwner') {
          return `new OrderBookRules.RenameOwnerRule(OrderBookComputations.Noop).apply(cur, OrderBookRuleParams.RenameOwnerParams(nextOwner = ${JSON.stringify(step.nextOwner)}))`;
        }
        return `new OrderBookRules.CloseBookRule(OrderBookComputations.Noop).apply(cur, OrderBookRuleParams.CloseBookParams(reason = ${JSON.stringify(step.reason)}))`;
      },
    },

    // Model 3: QuotaPool — Decimal(scale=8), Map[String, Int], enum status, 3 commands
    {
      name: 'QuotaPool',
      pkg: 'example.trace.quota',
      yaml: `
system: tracequota
context: core
exactTypes:
  - name: Crypto8
    form: decimal
    scale: 8
aggregates:
  - name: QuotaPool
    aliases: [q, state]
    stateFields:
      - status: String = "active"
      - slots: Map[String, Int] = {}
      - slotCap: Int = 50
      - feesPaid: Crypto8 = "0.00000000"
    commands:
      - name: Allocate
        parameters:
          - slot: String
          - qty: Int
          - fee: Crypto8
        produces: [Allocated]
      - name: Release
        parameters:
          - slot: String
          - qty: Int
        produces: [Released]
      - name: SetStatus
        parameters:
          - nextStatus: String
        produces: [StatusChanged]
    events:
      - name: Allocated
        fields:
          - slot: String
          - qty: Int
          - fee: Crypto8
      - name: Released
        fields:
          - slot: String
          - qty: Int
      - name: StatusChanged
        fields:
          - nextStatus: String
    ruleRefs:
      R_INACTIVE: "pool not active"
      R_BAD_INPUT: "invalid slot/qty/fee"
      R_SLOT_CAP: "slot cap exceeded"
      R_SLOT_UNDERFLOW: "release exceeds allocated"
      R_BAD_STATUS: "unsupported status"
`,
      earsFiles: {
        'allocate.ears': `
slice QuotaPool.Allocate
axioms:
  [AX_CAP]    ALWAYS q.slots[slot] <= q.slotCap
  [AX_NONNEG] ALWAYS q.slots[slot] >= 0
rules:
  [R_INACTIVE]  IF q.status in {"paused", "closed"} THEN SHALL reject request with R_INACTIVE
  [R_BAD_INPUT] IF slot is empty or qty <= 0 or fee <= 0 THEN SHALL reject request with R_BAD_INPUT
  [R_SLOT_CAP]  IF q.slots[slot] + qty > q.slotCap THEN SHALL reject request with R_SLOT_CAP
  [R_OK]        WHILE not (q.status in {"paused", "closed"}) and slot is not empty and qty > 0 and fee > 0 and q.slots[slot] + qty <= q.slotCap
                WHEN Allocate SHALL emit Allocated
                post:
                  q.slots'[slot] = q.slots[slot] + qty
                  q.feesPaid' = q.feesPaid + fee
`,
        'release.ears': `
slice QuotaPool.Release
rules:
  [R_INACTIVE]       IF q.status == "closed" THEN SHALL reject request with R_INACTIVE
  [R_BAD_INPUT]      IF slot is empty or qty <= 0 THEN SHALL reject request with R_BAD_INPUT
  [R_SLOT_UNDERFLOW] IF qty > q.slots[slot] THEN SHALL reject request with R_SLOT_UNDERFLOW
  [R_OK]             WHILE q.status != "closed" and slot is not empty and qty > 0 and qty <= q.slots[slot]
                     WHEN Release SHALL emit Released
                     post:
                       q.slots'[slot] = q.slots[slot] - qty
`,
        'status.ears': `
slice QuotaPool.SetStatus
rules:
  [R_BAD_STATUS] IF not (nextStatus in {"active", "paused", "closed"}) THEN SHALL reject request with R_BAD_STATUS
  [R_OK]         WHILE nextStatus in {"active", "paused", "closed"}
                 WHEN SetStatus SHALL emit StatusChanged
                 post:
                   q.status' = nextStatus
`,
      },
      initialState: () => ({
        status: 'active',
        slots: {},
        slotCap: 50,
        feesMicro8: 0n,
      }),
      genCommand: (rng, st) => {
        const roll = rng();
        const slotNames = ['gpu-a', 'gpu-b', 'cpu-1', ''];
        if (roll < 0.48) {
          return {
            cmd: 'Allocate',
            slot: pick(rng, slotNames),
            qty: pick(rng, [-1, 0, 5, 15, 30, 55]),
            feeMicro8: pick(rng, [-100n, 0n, 1n, 12345678n, 50000000n]),
          };
        }
        if (roll < 0.80) {
          const existing = Object.keys(st.slots);
          const s = existing.length > 0 && rng() < 0.75 ? pick(rng, existing) : pick(rng, slotNames);
          return { cmd: 'Release', slot: s, qty: pick(rng, [-2, 0, 5, 10, 40]) };
        }
        return { cmd: 'SetStatus', nextStatus: pick(rng, ['active', 'paused', 'closed', 'bogus']) };
      },
      jsStep: (st, step) => {
        const next = { ...st, slots: { ...st.slots } };
        if (step.cmd === 'Allocate') {
          if (st.status === 'paused' || st.status === 'closed') return { ok: false, code: 'R_INACTIVE', next: st };
          if (!step.slot || step.qty <= 0 || step.feeMicro8 <= 0n) return { ok: false, code: 'R_BAD_INPUT', next: st };
          const cur = st.slots[step.slot] ?? 0;
          if (cur + step.qty > st.slotCap) return { ok: false, code: 'R_SLOT_CAP', next: st };
          next.slots[step.slot] = cur + step.qty;
          next.feesMicro8 = st.feesMicro8 + step.feeMicro8;
          return { ok: true, event: 'Allocated', next };
        }
        if (step.cmd === 'Release') {
          if (st.status === 'closed') return { ok: false, code: 'R_INACTIVE', next: st };
          if (!step.slot || step.qty <= 0) return { ok: false, code: 'R_BAD_INPUT', next: st };
          const cur = st.slots[step.slot] ?? 0;
          if (step.qty > cur) return { ok: false, code: 'R_SLOT_UNDERFLOW', next: st };
          next.slots[step.slot] = cur - step.qty;
          return { ok: true, event: 'Released', next };
        }
        if (step.cmd === 'SetStatus') {
          if (!['active', 'paused', 'closed'].includes(step.nextStatus)) return { ok: false, code: 'R_BAD_STATUS', next: st };
          next.status = step.nextStatus;
          return { ok: true, event: 'StatusChanged', next };
        }
        throw new Error(`Unknown cmd ${step.cmd}`);
      },
      formatJsState: st => {
        const fmt8 = v => {
          const sign = v < 0n ? '-' : '';
          const abs = v < 0n ? -v : v;
          const whole = abs / 100000000n;
          const frac = String(abs % 100000000n).padStart(8, '0');
          return `${sign}${whole}.${frac}`;
        };
        const sl = Object.keys(st.slots).sort().map(k => `${k}=${st.slots[k]}`).join(',');
        return `st=${st.status}|fee=${fmt8(st.feesMicro8)}|slots={${sl}}`;
      },
      scalaInitialExpr: () =>
        'QuotaPoolEntity.State(status = "active", slots = Map.empty[String, Long], slotCap = 50L, feesPaid = BigDecimal("0.00000000"))',
      scalaFormatState: `def fmtState(s: QuotaPoolEntity.State): String = {
      val sl = s.slots.toSeq.sortBy(_._1).map { case (k, v) => s"$k=$v" }.mkString(",")
      s"st=\${s.status}|fee=\${s.feesPaid.setScale(8).bigDecimal.toPlainString}|slots={$sl}"
    }`,
      scalaStepExpr: step => {
        const fmt8 = v => {
          const sign = v < 0n ? '-' : '';
          const abs = v < 0n ? -v : v;
          const whole = abs / 100000000n;
          const frac = String(abs % 100000000n).padStart(8, '0');
          return `${sign}${whole}.${frac}`;
        };
        if (step.cmd === 'Allocate') {
          return `new QuotaPoolRules.AllocateRule(QuotaPoolComputations.Noop).apply(cur, QuotaPoolRuleParams.AllocateParams(slot = ${JSON.stringify(step.slot)}, qty = ${step.qty}L, fee = BigDecimal(${JSON.stringify(fmt8(step.feeMicro8))})))`;
        }
        if (step.cmd === 'Release') {
          return `new QuotaPoolRules.ReleaseRule(QuotaPoolComputations.Noop).apply(cur, QuotaPoolRuleParams.ReleaseParams(slot = ${JSON.stringify(step.slot)}, qty = ${step.qty}L))`;
        }
        return `new QuotaPoolRules.SetStatusRule(QuotaPoolComputations.Noop).apply(cur, QuotaPoolRuleParams.SetStatusParams(nextStatus = ${JSON.stringify(step.nextStatus)}))`;
      },
    },
  ];
}

function collectScalaFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectScalaFiles(full));
    else if (ent.name.endsWith('.scala')) out.push(full);
  }
  return out;
}

const SBT_IMPORT_RE = /^\s*import\s+(?:akka\.|play\.|javax\.inject\.|com\.google\.inject\.|com\.google\.protobuf\.|scalapb\.|scalikejdbc\.|[^\s]+\.(?:application\.aggregates|application\.process\.[^\s]+SagaModule|infrastructure\.\{?proto|infrastructure\.persistence\.converters|infrastructure\.bootstrap|infrastructure\.readside|infrastructure\.api)\b|[^\s]+\.(?:common\.(?:application|serialization|auth)|infra\.saga)\.)/mu;

function generateKernelStubs(stubDir) {
  const f = path.join(stubDir, 'CommonKernelStub.scala');
  fs.writeFileSync(f, `
package net.imadz.common

trait CborSerializable

object CommonTypes {
  final case class iMadzError(code: String, message: String)
  trait DomainService
  trait InvariantRule[E, S, P] {
    def apply(state: S, params: P): Either[iMadzError, List[E]]
  }
  trait AggregateEventHandler[E, S] {
    def apply(state: S, event: E): S
  }
}
`.trim() + '\n');
  return [f];
}

function buildTraceDriverScala(model, traces) {
  const lines = [
    `package ${model.pkg}.trace`,
    '',
    `import ${model.pkg}.domain.entities.${model.name}Entity`,
    `import ${model.pkg}.domain.entities.${model.name}Axioms`,
    `import ${model.pkg}.domain.entities.behaviors.${model.name}EventHandler`,
    `import ${model.pkg}.domain.invariants.${model.name}Rules`,
    `import ${model.pkg}.domain.invariants.params.${model.name}RuleParams`,
    `import ${model.pkg}.domain.services.${model.name}Computations`,
    `import ${model.pkg}.domain.values._`,
    '',
    'object StatefulTraceDriver {',
    `  ${model.scalaFormatState}`,
    '',
  ];

  for (const tr of traces) {
    lines.push(`  private def runSeed${tr.seed}(): Int = {`);
    lines.push('    var failures = 0');
    lines.push(`      val init = ${model.scalaInitialExpr()}`);
    lines.push('      var cur = init');
    lines.push(`      val accepted = scala.collection.mutable.ListBuffer.empty[${model.name}Entity.Event];`);
    for (let i = 0; i < tr.steps.length; i += 1) {
      const { step, expected } = tr.steps[i];
      lines.push(`      { // step ${i}: ${step.cmd}`);
      lines.push(`        val res = ${model.scalaStepExpr(step)}`);
      if (expected.ok) {
        lines.push('        res match {');
        lines.push('          case Right(events) =>');
        lines.push(`            if (events.map(_.getClass.getSimpleName) != List(${JSON.stringify(expected.event)})) {`);
        lines.push(`              println(s"FAIL|seed=${tr.seed}|step=${i}|cmd=${step.cmd}|reason=event_mismatch|got=\${events.map(_.getClass.getSimpleName)}")`);
        lines.push('              failures += 1');
        lines.push('            }');
        lines.push(`            cur = events.foldLeft(cur)(${model.name}EventHandler.apply)`);
        lines.push('            accepted ++= events');
        lines.push(`            val vAx = ${model.name}Axioms.checkAxioms(cur)`);
        lines.push('            if (vAx.nonEmpty) {');
        lines.push(`              println(s"FAIL|seed=${tr.seed}|step=${i}|cmd=${step.cmd}|reason=axiom_violated|axioms=\${vAx.mkString(",")}|state=\${fmtState(cur)}")`);
        lines.push('              failures += 1');
        lines.push('            }');
        lines.push('            val gotState = fmtState(cur)');
        lines.push(`            val expState = ${JSON.stringify(expected.stateStr)}`);
        lines.push('            if (gotState != expState) {');
        lines.push(`              println(s"FAIL|seed=${tr.seed}|step=${i}|cmd=${step.cmd}|reason=state_mismatch|expected=$expState|got=$gotState")`);
        lines.push('              failures += 1');
        lines.push('            }');
        lines.push('          case Left(err) =>');
        lines.push(`            println(s"FAIL|seed=${tr.seed}|step=${i}|cmd=${step.cmd}|reason=unexpected_reject|expected=${expected.event}|got=\${err.code}|state=\${fmtState(cur)}")`);
        lines.push('            failures += 1');
        lines.push('        }');
      } else {
        lines.push('        res match {');
        lines.push('          case Left(err) =>');
        lines.push(`            if (err.code != ${JSON.stringify(expected.code)}) {`);
        lines.push(`              println(s"FAIL|seed=${tr.seed}|step=${i}|cmd=${step.cmd}|reason=reject_code_mismatch|expected=${expected.code}|got=\${err.code}|state=\${fmtState(cur)}")`);
        lines.push('              failures += 1');
        lines.push('            }');
        lines.push('          case Right(events) =>');
        lines.push(`            println(s"FAIL|seed=${tr.seed}|step=${i}|cmd=${step.cmd}|reason=unexpected_accept|expected=${expected.code}|got=\${events.map(_.getClass.getSimpleName)}|state=\${fmtState(cur)}")`);
        lines.push('            failures += 1');
        lines.push('        }');
      }
      lines.push('      }');
    }
    lines.push(`      val replayed = ${model.name}Axioms.replay(init, accepted.toSeq)`);
    lines.push('      if (fmtState(replayed) != fmtState(cur)) {');
    lines.push(`        println(s"FAIL|seed=${tr.seed}|step=REPLAY|reason=replay_mismatch|replayed=\${fmtState(replayed)}|cur=\${fmtState(cur)}")`);
    lines.push('        failures += 1');
    lines.push('      }');
    lines.push('    failures');
    lines.push('  }');
  }

  lines.push('  def main(args: Array[String]): Unit = {');
  lines.push(`    val failures = ${traces.map(t => `runSeed${t.seed}()`).join(' + ')}`);
  lines.push('    println(s"TRACE_DONE|failures=$failures")');
  lines.push('    if (failures > 0) sys.exit(1)');
  lines.push('  }');
  lines.push('}');
  return lines.join('\n') + '\n';
}

const toolchain = detectScalaToolchain();
const cpRes = toolchain.available
  ? resolveScalaTestClasspath({ scalaClasspath: SCALA_CP_ARG, scalaBinaryVersion: toolchain.binaryVersion })
  : { jars: [], source: 'none' };

const models = buildStatefulModels();
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'truthsrc-stateful-trace-'));
const results = [];

try {
  for (const model of models) {
    const dir = path.join(tmpBase, model.name);
    const structDir = path.join(dir, 'structures');
    const domDir = path.join(dir, 'behaviors', 'domain');
    fs.mkdirSync(structDir, { recursive: true });
    fs.mkdirSync(domDir, { recursive: true });
    fs.writeFileSync(path.join(structDir, 'model.yaml'), model.yaml.trim() + '\n');
    for (const [fn, content] of Object.entries(model.earsFiles)) {
      fs.writeFileSync(path.join(domDir, fn), content.trim() + '\n');
    }

    const compileRes = compileCanonicalV2({
      structuresDir: structDir,
      specsPath: domDir,
      solver: 'z3',
      checkGaps: true,
      checkBilingual: false,
    });
    if (!compileRes.passed) {
      results.push({
        model: model.name,
        stage: 'compile-v2',
        passed: false,
        diagnostics: (compileRes.diagnostics ?? []).map(d => `${d.code}:${d.message}`),
      });
      continue;
    }

    const outDir = path.join(dir, 'out');
    generateScalaCqrsPlayServiceV2(compileRes.canonical, { outDir, packageName: model.pkg });

    // Generate deterministic multi-step traces via JS reference state machine
    const traces = [];
    let totalAccepted = 0;
    let totalRejected = 0;
    for (let s = 1; s <= SEEDS; s += 1) {
      const rng = mulberry32(s * 2654435761);
      let st = model.initialState();
      const steps = [];
      for (let i = 0; i < STEPS; i += 1) {
        const step = model.genCommand(rng, st);
        const out = model.jsStep(st, step);
        st = out.next;
        if (out.ok) totalAccepted += 1;
        else totalRejected += 1;
        steps.push({
          step,
          expected: out.ok
            ? { ok: true, event: out.event, stateStr: model.formatJsState(st) }
            : { ok: false, code: out.code },
        });
      }
      traces.push({ seed: s, steps });
    }

    if (!toolchain.available) {
      results.push({
        model: model.name,
        stage: 'preflight',
        skipped: !STRICT,
        passed: !STRICT,
        reason: 'scalac/scala binaries not found on PATH',
        stepsGenerated: SEEDS * STEPS,
        totalAccepted,
        totalRejected,
      });
      continue;
    }

    const stubDir = path.join(dir, 'stubs');
    const driverDir = path.join(dir, 'driver');
    const classesDir = path.join(dir, 'classes');
    fs.mkdirSync(stubDir, { recursive: true });
    fs.mkdirSync(driverDir, { recursive: true });
    fs.mkdirSync(classesDir, { recursive: true });

    const kernelStubs = generateKernelStubs(stubDir);
    const driverFile = path.join(driverDir, 'StatefulTraceDriver.scala');
    fs.writeFileSync(driverFile, buildTraceDriverScala(model, traces), 'utf8');

    const scaffoldScala = collectScalaFiles(path.join(outDir, 'generated-scaffold/scala'))
      .filter(f => !SBT_IMPORT_RE.test(fs.readFileSync(f, 'utf8')));
    const cp = cpRes.jars.join(path.delimiter);
    const t0 = Date.now();
    const comp = spawnSync('scalac', [...(cp ? ['-cp', cp] : []), '-d', classesDir, ...kernelStubs, ...scaffoldScala, driverFile], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 90_000,
    });
    if (comp.status !== 0) {
      results.push({
        model: model.name,
        stage: 'scalac',
        passed: false,
        elapsedMs: Date.now() - t0,
        stderr: (comp.stderr || comp.stdout || '').slice(0, 1200),
      });
      continue;
    }
    const runCp = cp ? `${classesDir}${path.delimiter}${cp}` : classesDir;
    const run = spawnSync('scala', ['-cp', runCp, `${model.pkg}.trace.StatefulTraceDriver`], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    const elapsedMs = Date.now() - t0;
    const lines = String(run.stdout ?? '').split('\n').filter(Boolean);
    const failLines = lines.filter(l => l.startsWith('FAIL|'));
    results.push({
      model: model.name,
      stage: 'jvm-trace',
      passed: run.status === 0 && failLines.length === 0,
      elapsedMs,
      seeds: SEEDS,
      stepsPerSeed: STEPS,
      totalSteps: SEEDS * STEPS,
      totalAccepted,
      totalRejected,
      divergenceCount: failLines.length,
      sampleDivergences: failLines.slice(0, 8),
      stderr: run.status !== 0 ? String(run.stderr ?? '').slice(0, 600) : '',
    });
    process.stderr.write(
      `[stateful-trace:jvm] ${model.name} ${run.status === 0 && failLines.length === 0 ? 'PASS' : 'FAIL'} (${(elapsedMs / 1000).toFixed(1)}s, ${SEEDS * STEPS} steps: ${totalAccepted} accepted / ${totalRejected} rejected)\n`,
    );
  }
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}

const summary = {
  seeds: SEEDS,
  stepsPerSeed: STEPS,
  totalModels: models.length,
  passedModels: results.filter(r => r.passed).length,
  totalStepsExecuted: results.reduce((acc, r) => acc + (r.totalSteps ?? 0), 0),
  totalDivergences: results.reduce((acc, r) => acc + (r.divergenceCount ?? 0), 0),
  results,
};
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
if (results.some(r => !r.passed)) process.exit(1);
