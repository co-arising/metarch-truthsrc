# co-arising 2.1 (`@madpolaris/truthsrc` v2.1.0) Release Notes

> **Release Target**: `v2.1.0`（GA 基线 `v2.0.0` @ `df54bbb` 由 tag 保留，本文描述其上的第一个次版本）
> **Runtime Requirements**: Node.js `>= 22.13.0`（零运行时 npm 依赖）、Z3（`PATH` 上的 `z3`）、JVM 目标可选 Scala 2.13（`scalac`/`scala` + ScalaTest；verify-gate 现按 build.sbt `scalaVersion` 校验工具链主次版本）。

---

## Highlights

### 1. Monarch 0.3.0 Durable Pipeline Bridge（`pipelines[]` → 持久执行宿主）
- **`pipelines[].steps[].outcomes` 全链透传（GL-16 闭环）**：`continue` 结果折叠进 confirmed-prefix；其余 outcome 映射 `StageFailedException(StageError(step, code, kind, detail))` 即 manual-recovery 纪律。
- **三层发射（GL-26 分层收口）**：`application/process/<Flow>MonarchExecution` 只承载纯 plan（`Plan`/`State`/step ADT/`Stages` 端口 + `stepInterpreter(stages)`）；`infrastructure/persistence/<Flow>MonarchStateCodec` 承载 play-json 持久化编码（envelope 钉死 `PlanVersion`）；`infrastructure/bootstrap/<Flow>MonarchBootstrap` 持有 `PersistenceId`（`<flowKebab>-<correlationId>`）并组装 `PersistentMonarch.behavior`（Guice eager singleton）。application 层零 `play.api`/`StateCodec`/`PersistentMonarch`/`PersistenceId`——`verify-v2` 的 onion 门禁对 Monarch 产物强制通过。
- **`aggregates[*].deadlines` 发射（GL-15 闭环）**：带 deadlines 的聚合发射 `infrastructure/bootstrap/<Agg>DeadlineScheduler`（Akka Timer → `sharding.entityRefFor(...)` 触发 deadline 命令）；`build.sbt` 仅为含 `pipelines[]`/deadlines 的项目追加 `monarch-core`/`monarch-persistence` 0.3.0 依赖。

### 2. Witness Synthesis Hardening（TS-17 / GL-14 全闭环）
- **聚合不变量注入（TS-17 闭环）**：compiler 以 `aggInvariantsByAggName` 为每个切片的见证合成注入聚合级 `extraInvariantAxioms`——零 axiom 块的 `.ears` 文件不再合成违反聚合不变量的退化见证。
- **verify-gate 版本闸门（GL-21 闭环）**：`V2_SCALA_VERSION_MISMATCH`——PATH 上 `scalac` 主次版本与 build.sbt `scalaVersion` 不符即阻断，杜绝 2.12/2.13 推断差异造成的假红。

### 3. Isolation-Zone Honesty（GL-24 闭环）
- never-overwrite 隔离区骨架（server-snapshot-provider、`<port>-connector`）一律加 `@cloze:start..@cloze:end` 围栏并以 `throw UnsupportedOperationException("CLOZE_NOT_IMPLEMENTED: <slot>")` 起步——恒值 stub（fail-open 的 `Future.successful(true)`）不再静默通过 verify；`provenanceCheck` 的 unimplemented 检测首次覆盖隔离区。
- `<base>.api` 的空 `ApiAcknowledgements` 标记仅在无 `*Acknowledgement` 值对象模块时发射（消除重复定义）。

---

## Explicit Scope Boundaries (Honest Disclosure)

1. **Monarch 宿主为可装配骨架**：`<Flow>MonarchBootstrap.behaviorFor` 已编译通过并进入 Guice 图，但生成器不发射 actor spawn 点与真实 `Stages` 实现——运行时接线（spawn + stages 注入）留给宿主工程按需完成。
2. **Witness Synthesis 后态公理（登记待上游）**：见证合成仅对前态求解公理满足性；折叠重写计数基线的聚合需真源侧声明可达态白名单公理（appssv GL-25 实证），上游修复方向为对 `post` 后态补一轮求解。
3. **CI Matrix**：本版本以本地门禁验收（v2.1 单测 3/3、`lint:arch` 633 文件 0 issues、`check:contracts`、`test:wave9` 42/42、acceptance 31/31；下游 appssv-v2 `verify-v2 --strict --mutation-gate` 全绿 + `sbt -batch stage` exit 0 + `audit-coverage-v2` 502/502）。push/PR 触发的 Linux + macOS 矩阵见 `.github/workflows/`。
