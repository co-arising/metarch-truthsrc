# Expressiveness ledger

Business invariants the truth language cannot yet say, recorded as
they are found instead of patched around one at a time. Each entry
names the business statement in its own words, the missing expressive
capability, the temporary workaround in use, and the status. Review
this ledger before extending the language: an extension should close
ledger entries, and a workaround that stops being temporary should
be promoted into an entry here first.

Format per entry: number / business statement / missing capability /
temporary workaround / status.

## Entries

### 1. Account conservation, per currency

- Business statement: "同币种圈存 + 可见余额 = 总权益" — per
  currency, amounts reserved for transfer out plus the visible
  available balance equal total equity (CNY 10000, reserve 100 out:
  available 9900 + reserved 100, total unchanged); a transfer in adds
  the event amount to the total of the same currency.
- Missing capability (as found, 2026-12-11): no stored total to
  conserve against; `sum` could not sum a Map projection
  (`sum(map.values.amount)`), had no per-currency filter, and
  silently typed non-sequence arguments as decimal (fail-open); no
  state derived-function slot, so a derived quantity could not be
  named once and consumed by the axiom, the Z3 gate, and generated
  Scala; EARS postconditions had no map-entry removal syntax, so
  confirm/cancel posts described the reservation as still present
  while the generated fold removed it.
- Temporary workaround (retired): the writable subset only —
  `balance >= 0` axiom plus the `INSUFFICIENT_BALANCE` guard;
  reservation post rows wrote the `reservation` placeholder and the
  fold followed the participant phase.
- Status: **closed 2026-12-12**. `aggregates[].stateFunctions[]`
  declares pure derived quantities (`totalEquity(ccy)` in
  saga-sample); `sum(map.values.<numeric> where <field> == <expr>)`
  projection/filter summation is fail-closed typed; the SMT encoder
  inlines stateFunction calls (never an uninterpreted function) and
  gives map-projection sums a put/remove transition relation, so the
  conservation axiom is proved on every slice; generated Scala is a
  pure `<Agg>StateFunctions` function consumed by `checkAxioms`;
  `map'[key] = none` expresses entry removal in posts; `totalBalance`
  is the stored per-currency total the derived equity conserves
  against. Commit: see the saga-sample conservation commit on
  `hardening/wave0-2026-12-11` (2026-12-12).

### 2. Richer `where` filters on aggregate sums

- Business statement: sums filtered by more than element-field
  equality, e.g. "reserved amounts above the reporting threshold in
  currencies other than the settlement currency".
- Missing capability: `sum(... where ...)` accepts only conjunctions
  of element-field `==`/`!=` against an outer expression. Range,
  disjunction, and element-field-to-element-field predicates are
  rejected fail-closed.
- Temporary workaround: none in use; declare one derived function
  per equality slice.
- Status: open.

### 3. Quantifiers and set/membership forms inside state derived functions

- Business statement: derived predicates over all entries, e.g.
  "every reservation is in a currency the account holds".
- Missing capability: the stateFunction expression subset excludes
  quantifier / `in` / set / interval / emptiness / host / extern
  forms (fail-closed), so such a predicate cannot be named as a
  derived function; it can only be written inline in an axiom.
- Temporary workaround: inline the predicate in the axiom.
- Status: open.

### 4. Sequence projection and filtered sequence sums

- Business statement: "total of the amounts of the last N entries"
  over a sequence of records.
- Missing capability: `sum(seqField)` sums a numeric sequence only;
  `sum(seq.values.amount)`-style record projection and filtering a
  sequence are rejected. Whole-sequence post writes also give the
  aggregate sum no transition relation (the post sum stays a free
  scalar — sound, but the invariant then cannot be proved across
  that fold).
- Temporary workaround: model the collection as a Map when a
  projected/filtered sum must be proved.
- Status: open.

### 5. Record-valued post expressions

- Business statement: a fold that stores a computed record, e.g.
  "the reservation is recorded with the fee already deducted".
- Missing capability: post values cannot construct a record; the
  participant `reservation` placeholder stores the payload whole, and
  the SMT encoder resolves its fields by same-named command
  parameters (`reservation.amount` is the `amount` parameter). A post
  value that cannot be decomposed into fields leaves the aggregate
  sum without a transition relation (free post scalar, sound).
- Temporary workaround: carry the final field values as command
  parameters so the placeholder decomposition is exact.
- Status: open.

### 6. Axiom free variables and the runtime key set

- Business statement: an invariant quantified over a dimension that
  is not a Map key in state, e.g. "for every currency, equity is
  non-negative" on an account holding no balance entry yet.
- Missing capability: an axiom free variable must be anchored by a
  Map index inside the axiom (`totalBalance[ccy]`); the SMT encoding
  treats it as a free constant (effectively universal), while the
  generated runtime check iterates that Map's keys
  (`keys.exists`), so currencies absent from the anchoring Map are
  checked by Z3 but not at runtime.
- Temporary workaround: anchor on the Map whose key set covers every
  reachable dimension value (in saga-sample, `totalBalance` keys
  cover every currency that can hold a reservation).
- Status: open.

### 7. Cross-aggregate derived quantities

- Business statement: a derived quantity spanning aggregates, e.g.
  "household total equity across all member accounts".
- Missing capability: stateFunctions are scoped to one aggregate;
  there is no cross-aggregate derived slot (and no consistency
  boundary such a quantity could be checked inside).
- Temporary workaround: a read-model projection computes it outside
  the invariant gate.
- Status: open.

### 8. Optional-valued map entries in sums

- Business statement: summing a Map whose values may be absent,
  treating absence as zero.
- Missing capability: `sum(map.values.<numeric>)` requires a numeric
  projection; an Optional numeric projection is rejected rather than
  given a defined absent-as-zero semantics in SMT and Scala alike.
- Temporary workaround: keep the summed field non-optional in truth.
- Status: open.
