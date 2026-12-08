// Starter templates & coverage manifest entries extracted from init-v2.mjs (#19, OPT-C2).

export function buildStarterStructureYaml(system, context) {
  return `system: ${system}
context: ${context}

exactTypes:
  - name: QtyDecimal
    form: decimal
    scale: 2

ports:
  - name: QuotaPort
    operations:
      - name: submit
        parameters:
          - actor: ActorId
          - reqId: RequestId
          - qty: QtyDecimal

valueObjects:
  - name: QuotaAck
    fields:
      - replayed: Bool
      - accepted: Bool

externContracts:
  - name: actorAuthorized
    params:
      - actor: ActorId
  - name: requestRecorded
    params:
      - actor: ActorId
      - reqId: RequestId

aggregates:
  - name: QuotaBucket
    aliases: [bucket, state, quotabucket]
    stateFields:
      - minQty: QtyDecimal = "1.00"
      - maxQty: QtyDecimal = "100.00"
      - usedQty: QtyDecimal = "0.00"
      - totalCap: QtyDecimal = "500.00"
    commands:
      - name: Reserve
        parameters:
          - qty: QtyDecimal
        produces: [QuotaReserved]
    events:
      - name: QuotaReserved
        fields:
          - qty: QtyDecimal
    ruleRefs:
      QTY_RANGE: "requested quantity within min..max"
      CAP_EXCEEDED: "requested quantity within remaining capacity"

stories:
  - name: QuotaIntake
    pins: [QuotaRequestOriginal]
    responses: [QuotaAck]
    callerContract:
      idempotencyKey: "(actor, reqId)"
`;
}

export const STARTER_DOMAIN_EARS = `slice QuotaBucket.Reserve

where:
  validQty  = qty in [bucket.minQty..bucket.maxQty] as "quantity within allowed range"
  withinCap = bucket.usedQty + qty <= bucket.totalCap as "within bucket capacity"

axioms:
  [AX-QB-1] ALWAYS bucket.usedQty <= bucket.totalCap

rules:
  [QTY_RANGE]    IF not validQty  THEN SHALL reject request with QTY_RANGE
  [CAP_EXCEEDED] IF not withinCap THEN SHALL reject request with CAP_EXCEEDED

  [QUOTA_RESERVED] WHILE validQty and withinCap
                   WHEN Reserve
                   SHALL emit QuotaReserved
                   post:
                     bucket.usedQty' = bucket.usedQty + qty
`;

export const STARTER_APP_EARS = `story QuotaIntake layer application

where:
  extern actorAuthorized(actor)
  extern requestRecorded(actor, reqId)

rules:
  [QI-01] IF not actorAuthorized(actor)
          WHEN QuotaPort.submit
          THEN SHALL reject request with UNAUTHORIZED

  [QI-02] WHILE not requestRecorded(actor, reqId)
          WHEN QuotaPort.submit AND actorAuthorized(actor)
          SHALL pin QuotaRequestOriginal from (actor, reqId)
            AND dispatch QuotaBucket.Reserve
            AND respond QuotaAck with ack.replayed == false and ack.accepted == true

  [QI-03] WHILE requestRecorded(actor, reqId)
          WHEN QuotaPort.submit AND actorAuthorized(actor)
          SHALL respond QuotaAck with ack.replayed == true and ack.accepted == true
            AND SHALL NOT dispatch QuotaBucket.Reserve
`;

export function buildStarterBindingYaml(system, context, targets = ['typescript']) {
  const hasTs = targets.includes('typescript');
  const forbiddenBlock = hasTs
    ? `  - id: ARCH_DOMAIN_NO_HANDWRITTEN
    scopePrefix: generated-scaffold/ts/
    forbidPattern: "from\\\\s+[\\"']\\\\.\\\\./\\\\.\\\\./handwritten/"
    reason: generated domain scaffold must not import handwritten infrastructure adapters`
    : `  - id: ARCH_DOMAIN_NO_PLAY_IMPORT
    scopePrefix: generated-scaffold/scala/
    forbidPattern: "^import\\\\s+[^\\\\s]+\\\\.handwritten\\\\."
    reason: generated Scala scaffold must not depend on handwritten namespaces`;
  return `schemaVersion: co-arising.effect-binding/v2
system: ${system}
context: ${context}
architectureStyle: cqrs-es-three-phase-effect
forbiddenImports:
${forbiddenBlock}
effects:
  - name: QuotaIntakeEffect
    protocol: idempotent-consumer
    idempotencyKey: "(actor, reqId)"
    timeoutMs: 3000
    maxRetries: 3
    compensationRequiresAbsenceProof: true
    crashRecoveryZeroNewAuth: true
`;
}

export function buildTsCoverageEntries(ctxName) {
  return [
    {
      path: 'generated-scaffold/ts/exact.ts',
      branch: 'problem',
      tier: 'D1',
      stage: 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: 'co-arising.exact-runtime',
      shadowMode: 'none',
      rationale: 'Generated exact fixed-point decimal runtime',
    },
    {
      path: 'generated-scaffold/ts/types.ts',
      branch: 'problem',
      tier: 'D1',
      stage: 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: `${ctxName}.structures`,
      shadowMode: 'none',
      rationale: 'Generated domain value types',
    },
    {
      path: 'generated-scaffold/ts/quota-bucket.behavior.ts',
      branch: 'problem',
      tier: 'D1',
      stage: 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: 'QuotaBucket.Reserve',
      shadowMode: 'none',
      rationale: 'Generated L1 deterministic aggregate behavior',
    },
    {
      path: 'generated-scaffold/ts/quota-intake.port.ts',
      branch: 'problem',
      tier: 'D2',
      stage: 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: 'QuotaIntake',
      shadowMode: 'none',
      rationale: 'Generated application port contract',
    },
    {
      path: 'generated-scaffold/ts/domain/index.ts',
      branch: 'problem',
      tier: 'D1',
      stage: 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: `${ctxName}.domain`,
      shadowMode: 'none',
      rationale: 'Generated Onion domain layer barrel',
    },
    {
      path: 'generated-scaffold/ts/application/connectors.ts',
      branch: 'problem',
      tier: 'D2',
      stage: 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: `${ctxName}.application.connectors`,
      shadowMode: 'none',
      rationale: 'Generated outbound external-system connector ports',
    },
    {
      path: 'generated-scaffold/ts/application/index.ts',
      branch: 'problem',
      tier: 'D2',
      stage: 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: `${ctxName}.application`,
      shadowMode: 'none',
      rationale: 'Generated Onion application layer barrel',
    },
    {
      path: 'generated-scaffold/ts/interfaces/api/dto.ts',
      branch: 'solution',
      tier: 'S2',
      stage: 'stage-3-generated',
      evidenceTier: 'E3',
      contractRef: `${ctxName}.interfaces.api`,
      shadowMode: 'none',
      rationale: 'Generated inbound HTTP DTOs and rejection status mapper',
    },
    {
      path: 'generated-scaffold/ts/interfaces/http/quota-intake.controller.ts',
      branch: 'solution',
      tier: 'S2',
      stage: 'stage-3-generated',
      evidenceTier: 'E3',
      contractRef: 'QuotaIntake',
      shadowMode: 'none',
      rationale: 'Generated inbound HTTP controller for QuotaIntake',
    },
    {
      path: 'generated-scaffold/ts/interfaces/http/router.ts',
      branch: 'solution',
      tier: 'S2',
      stage: 'stage-3-generated',
      evidenceTier: 'E3',
      contractRef: `${ctxName}.interfaces.http`,
      shadowMode: 'none',
      rationale: 'Generated inbound HTTP router',
    },
    {
      path: 'generated-scaffold/ts/infrastructure/persistence/in-memory-store.ts',
      branch: 'solution',
      tier: 'S1',
      stage: 'stage-3-generated',
      evidenceTier: 'E2',
      contractRef: `${ctxName}.infrastructure.persistence`,
      shadowMode: 'none',
      rationale: 'Generated in-memory persistence and idempotency pin store',
    },
    {
      path: 'generated-scaffold/ts/infrastructure/connectors/effect-adapters.ts',
      branch: 'solution',
      tier: 'S1',
      stage: 'stage-3-generated',
      evidenceTier: 'E2',
      contractRef: `${ctxName}.infrastructure.connectors`,
      shadowMode: 'none',
      rationale: 'Generated outbound effect adapter wiring',
    },
    {
      path: 'generated-scaffold/ts/modules/bootstrap.ts',
      branch: 'solution',
      tier: 'S2',
      stage: 'stage-3-generated',
      evidenceTier: 'E3',
      contractRef: `${ctxName}.modules.bootstrap`,
      shadowMode: 'none',
      rationale: 'Generated DI composition root and node:http server',
    },
    {
      path: 'handwritten/quota-intake.cloze.ts',
      branch: 'problem',
      tier: 'D2',
      stage: 'stage-2-cloze',
      evidenceTier: 'E1',
      contractRef: 'QuotaIntake',
      shadowMode: 'none',
      rationale: 'Bounded @cloze application story handler verified by locked BDD oracle',
    },
    {
      path: 'handwritten/effects/quota-intake.effect-adapter.ts',
      branch: 'solution',
      tier: 'S1',
      stage: 'stage-2-cloze',
      evidenceTier: 'E2',
      contractRef: `${ctxName}.effects.QuotaIntake`,
      shadowMode: 'none',
      rationale: 'Starter S1 effect adapter skeleton generated from declared effect contract',
    },
    {
      path: 'handwritten/server.ts',
      branch: 'solution',
      tier: 'S2',
      stage: 'stage-0-raw',
      evidenceTier: 'E3',
      contractRef: `${ctxName}.server`,
      shadowMode: 'none',
      rationale: 'Runnable HTTP server composition entrypoint',
    },
  ];
}

export function buildScalaCoverageEntries(ctxName, pkgDir) {
  return [
    {
      path: `generated-scaffold/scala/${pkgDir}/DomainTypes.scala`,
      branch: 'problem',
      tier: 'D1',
      stage: 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: `${ctxName}.structures`,
      shadowMode: 'none',
      rationale: 'Generated Scala domain value types',
    },
    {
      path: `generated-scaffold/scala/${pkgDir}/QuotaBucketBehavior.scala`,
      branch: 'problem',
      tier: 'D1',
      stage: 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: 'QuotaBucket.Reserve',
      shadowMode: 'none',
      rationale: 'Generated Scala L1 aggregate behavior',
    },
    {
      path: `generated-scaffold/scala/${pkgDir}/QuotaIntakePort.scala`,
      branch: 'problem',
      tier: 'D2',
      stage: 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: 'QuotaIntake',
      shadowMode: 'none',
      rationale: 'Generated Scala application port contract',
    },
    {
      path: `generated-scaffold/scala/${pkgDir}/domain/DomainFacade.scala`,
      branch: 'problem',
      tier: 'D1',
      stage: 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: `${ctxName}.domain`,
      shadowMode: 'none',
      rationale: 'Generated Scala Onion domain facade',
    },
    {
      path: `generated-scaffold/scala/${pkgDir}/application/Connectors.scala`,
      branch: 'problem',
      tier: 'D2',
      stage: 'stage-3-generated',
      evidenceTier: 'E1',
      contractRef: `${ctxName}.application.connectors`,
      shadowMode: 'none',
      rationale: 'Generated Scala outbound connector ports',
    },
    {
      path: `generated-scaffold/scala/${pkgDir}/interfaces/api/ApiDto.scala`,
      branch: 'solution',
      tier: 'S2',
      stage: 'stage-3-generated',
      evidenceTier: 'E3',
      contractRef: `${ctxName}.interfaces.api`,
      shadowMode: 'none',
      rationale: 'Generated Scala inbound HTTP DTOs and status mapper',
    },
    {
      path: `generated-scaffold/scala/${pkgDir}/interfaces/http/QuotaIntakeController.scala`,
      branch: 'solution',
      tier: 'S2',
      stage: 'stage-3-generated',
      evidenceTier: 'E3',
      contractRef: 'QuotaIntake',
      shadowMode: 'none',
      rationale: 'Generated Scala inbound HTTP controller for QuotaIntake',
    },
    {
      path: `generated-scaffold/scala/${pkgDir}/interfaces/http/HttpRouter.scala`,
      branch: 'solution',
      tier: 'S2',
      stage: 'stage-3-generated',
      evidenceTier: 'E3',
      contractRef: `${ctxName}.interfaces.http`,
      shadowMode: 'none',
      rationale: 'Generated Scala inbound HTTP router',
    },
    {
      path: `generated-scaffold/scala/${pkgDir}/infrastructure/persistence/InMemoryStore.scala`,
      branch: 'solution',
      tier: 'S1',
      stage: 'stage-3-generated',
      evidenceTier: 'E2',
      contractRef: `${ctxName}.infrastructure.persistence`,
      shadowMode: 'none',
      rationale: 'Generated Scala in-memory persistence store',
    },
    {
      path: `generated-scaffold/scala/${pkgDir}/infrastructure/connectors/EffectAdapters.scala`,
      branch: 'solution',
      tier: 'S1',
      stage: 'stage-3-generated',
      evidenceTier: 'E2',
      contractRef: `${ctxName}.infrastructure.connectors`,
      shadowMode: 'none',
      rationale: 'Generated Scala outbound effect adapters',
    },
    {
      path: `generated-scaffold/scala/${pkgDir}/modules/BootstrapModule.scala`,
      branch: 'solution',
      tier: 'S2',
      stage: 'stage-3-generated',
      evidenceTier: 'E3',
      contractRef: `${ctxName}.modules.bootstrap`,
      shadowMode: 'none',
      rationale: 'Generated Scala DI composition root',
    },
    {
      path: `handwritten/scala/${pkgDir}/QuotaIntakeCloze.scala`,
      branch: 'problem',
      tier: 'D2',
      stage: 'stage-2-cloze',
      evidenceTier: 'E1',
      contractRef: 'QuotaIntake',
      shadowMode: 'none',
      rationale: 'Bounded Scala @cloze application handler verified by locked ScalaTest oracle',
    },
  ];
}
