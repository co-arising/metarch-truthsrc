# HTTP & SFTP Protocol Schema, Counterparty Fixtures & Wiring TCK Reference

## 1. HTTP `externContracts[].protocol` Schema

```yaml
externContracts:
  - name: eamsPurchaseNotifyAccepted
    ownerPort: PurchasePipelinePort
    params:
      - fileName: String
      - filePath: String
    protocol:
      description: "Notify EAMS batch gateway (F0100019) that the purchase request file is ready on SFTP."
      transport: http
      endpoint:
        urlKey: eams.server.url           # Config key ONLY (never literal URL/IP)
        method: POST
        serviceCode: "F0100019"
      wire:
        format: xml                       # json | xml
        envelope: [serviceCode, channel, channelSerialNumber, transDate, transTime]
        bodyFields: [appSsvFileName, appSsvFilePath]
      outcomeMapping:
        - when: { field: returnCode, eq: "000000" }
          result: true
        - when: { field: returnCode, in: ["EA000577", "FUNDSSV001"] }
          result: true
          semantics: idempotent-duplicate
        - when: { default: true }
          result: unknown                 # Mandatory fail-closed terminator
      idempotencyKey: channelSerialNumber
      timeout: 15s
      retries: { max: 3, backoff: exp }
      legacyAnchor: "ExternalAPIConstants.java:34 / PurchaseNotifyXml.java:31-41"
      counterpartyDocRef: "counterparty-spec://eams-f0100019-v2.1"
      verification:
        tier: counterparty-fixture
        verifiedAt: "2026-12-01"
        evidenceRef: ".truthsrc/extern-evidence/eamsPurchaseNotifyAccepted.json"
        approvedBy: "tech-lead"
```

## 2. SFTP `externContracts[].protocol` Schema

```yaml
externContracts:
  - name: ftpRequestFileTransferred
    ownerPort: PurchasePipelinePort
    params:
      - batchNumber: BatchNumber
    protocol:
      description: "Verify purchase request batch file uploaded to counterparty SFTP dropbox."
      transport: sftp
      endpoint:
        urlKey: ftp.host                  # Host config key ONLY (port/user/key via runtime config)
      wire:
        format: file
      sftp:
        op: upload                        # upload | download | exists
        remotePath: "purchase/request/{batchNumber}.txt"   # Safe relative path, no '..'
      timeout: 30s
      retries: { max: 3, backoff: exp }
      legacyAnchor: "SftpCommand.java / ExecutorSetting.java:18-30"
```

## 3. Independent Counterparty Fixtures (`governance/counterparty-fixtures/*.yaml`)

Keep mock fixtures **outside `truth/`** and author them directly from counterparty documentation so `mock-externs-v2` acts as an independent drift oracle:

```yaml
counterparty: "PartnerGateway"
sourceDocRef: "counterparty-spec://partner-v2.1"
endpoints:
  - extern: eamsPurchaseNotifyAccepted
    transport: http
    urlKey: eams.server.url
    method: POST
    contentType: "application/xml; charset=UTF-8"
    match:
      serviceCode: "F0100019"
      bodyContains: ["appSsvFileName", "appSsvFilePath"]
    responses:
      - name: primary-success
        status: 200
        outcome: true
        codeField: returnCode
        codeValue: "000000"
        body: "<Response><Head><returnCode>000000</returnCode></Head></Response>"
      - name: idempotent-duplicate
        status: 200
        outcome: true
        codeField: returnCode
        codeValue: "FUNDSSV001"
        body: "<Response><Head><returnCode>FUNDSSV001</returnCode></Head></Response>"
      - name: rejected
        status: 200
        outcome: false
        codeField: returnCode
        codeValue: "EA000999"
        body: "<Response><Head><returnCode>EA000999</returnCode></Head></Response>"
```

### CLI Commands

- **Validate zero drift between counterparty fixtures and `canonical-v2.json`**:
  ```bash
  truthsrc mock-externs-v2 --root . --validate-drift
  ```
- **Start standalone mock HTTP server** (prints `-D<urlKey>=...` overrides + fault injection via `?fault=http-500|malformed|unknown-code` or `X-Truthsrc-Mock-Scenario: <name>`):
  ```bash
  truthsrc mock-externs-v2 --root . --port 18090
  ```

## 4. Two-Tier Standalone Outer-Adapter TCKs (Zero Akka / MongoDB / PostgreSQL)

1. **`<Port>ConnectorProtocolTckSpec`** — directly tests `<Port>ConnectorImpl` against JDK `HttpServer` or embedded Apache MINA `sshd-sftp` (primary success, idempotent duplicate tolerance, unknown code fail-closed, HTTP 500 fail-closed, malformed body fail-closed, timeout clamp).
2. **`OuterAdapterWiringTckSpec`** — builds the real Guice graph from `HandwrittenBindingsModule` + `GeneratedBindingsModule` (stripping only inner eager `*Bootstrap`/`*DeadlineScheduler`), asserts `OutboundConnectorsPort` resolves to `ConnectorBackedOutboundConnectors` (never `DefaultOutboundConnectors`), and runs typed `*ExternPorts` → wire roundtrips + HTTP 500 / unreachable fail-closed checks in seconds.
