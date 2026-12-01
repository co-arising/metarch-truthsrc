# Verification Tiers, Redacted Live Probing & Strict Landing Gates (Issue #6)

## 1. Verification Tier Progression (`protocol.verification`)

| Tier | Meaning | Required Fields |
| :--- | :--- | :--- |
| `unverified` | Initial inbox draft; not yet verified against mock or TCK | `tier` |
| `simulated` | Passes `<Port>ConnectorProtocolTckSpec` + `OuterAdapterWiringTckSpec` against built-in stubs | `tier`, `verifiedAt` |
| `counterparty-fixture` | Passes `mock-externs-v2 --validate-drift` (0 drift) against independent `governance/counterparty-fixtures/` + outer TCKs | `tier`, `verifiedAt`, `evidenceRef` (recommended) |
| `live-probed` | Verified against an authorized sandbox/UAT endpoint with redacted receipt and human signoff | `tier`, `evidenceRef` (**mandatory**), `approvedBy` (**mandatory**), `verifiedAt` |

## 2. Redacted Non-Secret Evidence Receipt (`.truthsrc/extern-evidence/<extern>.json`)

Store only non-secret verification metadata — **NEVER** store raw URLs, hostnames, credentials, Bearer tokens, cookies, or raw PII payloads:

```json
{
  "schemaVersion": "co-arising.extern-evidence/v1",
  "extern": "p2bCustomerAccountResolved",
  "transport": "http",
  "urlKey": "p2b.server.url",
  "tier": "counterparty-fixture",
  "verifiedAt": "2026-12-01T00:00:00Z",
  "driftCheck": {
    "tool": "truthsrc mock-externs-v2 --validate-drift",
    "passed": true,
    "driftCount": 0
  },
  "tckSuites": [
    "SalarySavingPortalConnectorProtocolTckSpec",
    "OuterAdapterWiringTckSpec"
  ],
  "observedResponse": {
    "httpStatus": 200,
    "matchedOutcomeField": "success",
    "matchedOutcomeCode": "1",
    "payloadSha256": "redacted-sha256-of-anonymized-response"
  },
  "redacted": true,
  "approvedBy": "barry"
}
```

## 3. Strict Landing Gate Codes (`compile-v2 --strict-extern-protocol`)

| Error Code | When Triggered | Fix |
| :--- | :--- | :--- |
| `V2_EXTERN_PROTOCOL_DESCRIPTION_MISSING` | `protocol.description` is missing/empty under `--strict-extern-protocol` | Add a concise 1-sentence business/protocol description |
| `V2_EXTERN_PROTOCOL_ANCHOR_REQUIRED` | Neither `protocol.legacyAnchor` nor `protocol.counterpartyDocRef` is present under `--strict-extern-protocol` | Cite authoritative legacy file:line or counterparty spec ref |
| `V2_EXTERN_PROTOCOL_LIVE_EVIDENCE_INVALID` | Always active: invalid `verification.tier`, `tier: live-probed` missing `evidenceRef` or `approvedBy`, OR `evidenceRef` contains literal URL/credentials (`://`, `@`, `Bearer `, `password=`, `secret=`) | Use a relative redacted receipt path + explicit human `approvedBy` |
| `V2_EXTERN_PROTOCOL_LITERAL_ENDPOINT` | Always active: literal URL/credentials in `endpoint.urlKey`, `mq.channel`, or `counterpartyDocRef` | Replace with HOCON config key (`urlKey`) or non-secret doc ref |

## 4. Landing Checklist Before Merging

1. `truthsrc compile-v2 ... --strict-lineage --strict-extern-protocol` exits `0`.
2. `truthsrc mock-externs-v2 --root . --validate-drift` reports `passed: true, driftCount: 0`.
3. `sbt -batch "testOnly *ConnectorProtocolTckSpec *OuterAdapterWiringTckSpec"` passes with 0 failures.
4. `truthsrc verify-v2 --root . --strict` passes with 0 Onion DIP violations and 0 locked-test tampering.
5. `git diff` confirms zero literal URLs, tokens, or PII in `truth/`, `governance/counterparty-fixtures/`, or `.truthsrc/extern-evidence/`.
