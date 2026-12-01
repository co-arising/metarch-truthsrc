import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileCanonicalV2 } from '../lib/v2/compiler.mjs';
import { discoverStructuresDir } from '../lib/v2/ears-lsp.mjs';

const SHARED_CONTEXT = `
system: demo
context: wallet
roles:
  - name: Customer
    kind: human
    scope: tenant
nominalTypes:
  - CustomerId
exactTypes:
  - name: Money
    form: decimal
    scale: 2
`;

const AGG_YAML = `
aggregates:
  - name: Account
    id: accountId
    aliases: [account, state]
    stateFields:
      - name: accountId
        type: String
      - name: status
        type: String
        default: "OPEN"
        enum: [OPEN, FROZEN]
    commands:
      - name: Freeze
        parameters:
          - name: accountId
            type: String
    events:
      - name: AccountFrozen
        payload:
          - name: accountId
            type: String
`;

const READMODEL_YAML = `
readModels:
  - name: account-view
    sourceAggregate: Account
    sourceEvents: [AccountFrozen]
    visibleTo: [Customer]
    rowScope: self
    fields:
      - name: accountId
        type: String
        source: aggregateIdentity
      - name: status
        type: String
        source: stateField:status
`;

const PORTS_STORIES_YAML = `
ports:
  - name: RiskService
    kind: outbound
  - name: WalletPortal
    kind: inbound
    operations:
      - name: freezeAccount
        callerKind: human
        authz:
          mode: static-roles
          scope: tenant
          allowedRoles: [Customer]
        parameters:
          - customerId: CustomerId
stories:
  - name: FreezeAccountStory
    role: Customer
    goal: "Freeze account after risk check"
    soThat: "Risky accounts stop transacting"
    coversUseCases: []
    pins: []
    responses: []
`;

const EXTERNS_YAML = `
externContracts:
  - name: riskCleared
    ownerPort: RiskService
    params:
      - customerId: CustomerId
    protocol:
      description: "Verify customer risk clearance"
      transport: http
      endpoint:
        urlKey: risk.server.url
        method: POST
      wire:
        format: json
        envelope: []
        bodyFields: [customerId]
      outcomeMapping:
        - when: { field: ok, eq: "1" }
          result: true
        - when: { default: true }
          result: unknown
      idempotencyKey: customerId
      timeout: 5s
      retries: { max: 1, backoff: fixed }
      counterpartyDocRef: "counterparty-spec://risk-v1"
`;

const DOMAIN_EARS = `
slice Account.Freeze

rules:
  [ACC_ALREADY_FROZEN] IF account.status != "OPEN"
                       WHEN Freeze
                       THEN SHALL succeed-empty

  [ACC_FREEZE_OK]      WHILE account.status == "OPEN"
                       WHEN Freeze
                       SHALL emit AccountFrozen
                       post:
                         account.status' = "FROZEN"
`;

const STORY_EARS = `
story FreezeAccountStory layer application

where:
  extern riskCleared(customerId) as "Risk clearance check"

rules:
  [FRZ_01] IF not riskCleared(customerId)
           WHEN WalletPortal.freezeAccount
           THEN SHALL reject request with RISK_REJECTED

  [FRZ_02] WHILE riskCleared(customerId)
           WHEN WalletPortal.freezeAccount
           SHALL dispatch Account.Freeze
`;

const READSIDE_BINDING = `
schemaVersion: co-arising.readside-binding/v2
materializedViews:
  - name: account_view_mv
    strategy: dedicated-table
    refreshMode: stream
    servesReadModels: [account-view]
`;

const EFFECTS_BINDING = `
schemaVersion: co-arising.effect-binding/v2
architectureStyle: cqrs-es-three-phase-effect
effects:
  - name: RiskAuditEffect
    protocol: transactional-outbox
    idempotencyKey: customerId
`;

describe('Vertical Feature-Slice Layout (--truth-root) & Semantic Equivalence', () => {
  it('compiles unified --truth-root vertical slices identically to classic 3-dir layout (excluding bindings from structures)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'truthsrc-vslice-'));
    try {
      // Layout A: classic 3-directory layout
      const classicRoot = join(tmp, 'classic');
      mkdirSync(join(classicRoot, 'structures'), { recursive: true });
      mkdirSync(join(classicRoot, 'behaviors', 'domain'), { recursive: true });
      mkdirSync(join(classicRoot, 'behaviors', 'application'), { recursive: true });
      mkdirSync(join(classicRoot, 'bindings'), { recursive: true });

      writeFileSync(
        join(classicRoot, 'structures', 'wallet.yaml'),
        [SHARED_CONTEXT, AGG_YAML, READMODEL_YAML, PORTS_STORIES_YAML, EXTERNS_YAML].join('\n'),
        'utf8',
      );
      writeFileSync(join(classicRoot, 'behaviors', 'domain', 'account-freeze.ears'), DOMAIN_EARS, 'utf8');
      writeFileSync(join(classicRoot, 'behaviors', 'application', 'freeze.story.ears'), STORY_EARS, 'utf8');
      writeFileSync(join(classicRoot, 'bindings', 'wallet-readside.yaml'), READSIDE_BINDING, 'utf8');
      writeFileSync(join(classicRoot, 'bindings', 'wallet-effects.yaml'), EFFECTS_BINDING, 'utf8');

      const resClassic = compileCanonicalV2({
        structuresDir: join(classicRoot, 'structures'),
        specsPath: join(classicRoot, 'behaviors'),
        bindingsPath: join(classicRoot, 'bindings'),
        checkBilingual: false,
        strictExternProtocol: true,
      });
      assert.equal(resClassic.passed, true, `classic failed: ${JSON.stringify(resClassic.diagnostics)}`);

      // Layout B: Vertical Feature-Slice layout under a single --truth-root
      const sliceRoot = join(tmp, 'vertical');
      const s1 = join(sliceRoot, 'slices', '01-account-freeze');
      mkdirSync(join(sliceRoot, '00-shared'), { recursive: true });
      mkdirSync(join(s1, 'domain'), { recursive: true });
      mkdirSync(join(s1, 'application'), { recursive: true });

      writeFileSync(join(sliceRoot, '00-shared', 'context.struct.yaml'), SHARED_CONTEXT, 'utf8');
      writeFileSync(join(s1, 'account.agg.yaml'), AGG_YAML, 'utf8');
      writeFileSync(join(s1, 'read-models.struct.yaml'), READMODEL_YAML, 'utf8');
      writeFileSync(join(s1, 'ports-stories.struct.yaml'), PORTS_STORIES_YAML, 'utf8');
      writeFileSync(join(s1, 'externs.struct.yaml'), EXTERNS_YAML, 'utf8');
      const domFile = join(s1, 'domain', 'account-freeze.ears');
      writeFileSync(domFile, DOMAIN_EARS, 'utf8');
      writeFileSync(join(s1, 'application', 'freeze.story.ears'), STORY_EARS, 'utf8');
      writeFileSync(join(s1, 'readside.binding.yaml'), READSIDE_BINDING, 'utf8');
      writeFileSync(join(s1, 'effects.binding.yaml'), EFFECTS_BINDING, 'utf8');

      const resVertical = compileCanonicalV2({
        truthRoot: sliceRoot,
        checkBilingual: false,
        strictExternProtocol: true,
      });
      assert.equal(resVertical.passed, true, `vertical failed: ${JSON.stringify(resVertical.diagnostics)}`);

      // Assert deep semantic equivalence across structures, behaviors & readside bindings
      assert.equal(resVertical.canonical.system, resClassic.canonical.system);
      assert.equal(resVertical.canonical.context, resClassic.canonical.context);
      assert.deepEqual(
        resVertical.canonical.structures.aggregates.map(a => a.name),
        resClassic.canonical.structures.aggregates.map(a => a.name),
      );
      assert.deepEqual(
        resVertical.canonical.structures.externContracts.map(e => e.name),
        resClassic.canonical.structures.externContracts.map(e => e.name),
      );
      assert.deepEqual(
        resVertical.canonical.structures.readModels.map(r => r.name),
        resClassic.canonical.structures.readModels.map(r => r.name),
      );
      assert.deepEqual(
        resVertical.canonical.behaviors.map(b => `${b.layer}:${b.target}`).sort(),
        resClassic.canonical.behaviors.map(b => `${b.layer}:${b.target}`).sort(),
      );
      assert.equal(
        resVertical.canonical.readside?.materializedViews?.length,
        resClassic.canonical.readside?.materializedViews?.length,
      );
      assert.equal(resVertical.canonical.readside.materializedViews[0].name, 'account_view_mv');

      // LSP auto-discovery works from deep inside slices/01-account-freeze/domain/
      assert.equal(discoverStructuresDir(domFile), sliceRoot);

      // Path-layer violation is still enforced inside slices/<slice>/domain/
      writeFileSync(join(s1, 'domain', 'misplaced.story.ears'), STORY_EARS, 'utf8');
      const resBadLayer = compileCanonicalV2({ truthRoot: sliceRoot, checkBilingual: false });
      assert.equal(resBadLayer.passed, false);
      assert.ok(resBadLayer.diagnostics.some(d => d.code === 'V2_PATH_LAYER_MISMATCH'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
