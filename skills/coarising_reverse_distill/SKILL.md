---
name: coarising-reverse-distill
description: >-
  Reverse-distill production-grade legacy code (Java/Scala Akka Persistence,
  legacy PersistentFSM, ES + dual-write DB) into an orthogonal co-arising 2.0
  truth source (structures/*.yaml + behaviors/*.ears + bindings/*-effects.yaml),
  with per-slice file:line anchor inventory, engine/shadow-table stripping
  discipline, idempotency-contract preservation, and Z3-driven source-first
  triage into a three-way gap ledger.
---

# coarising-reverse-distill：生产代码逆向蒸馏为 v2 正交真源

本技能用于从生产级遗留代码逆向提取纯粹的**问题空间真源**与受控的**外部契约绑定**，绝不把老架构的框架胶水、双写 DB 妥协或自研跑批引擎搬进 `truth/`。

适用场景：用户给出一个生产级遗留代码仓库（如 Java/Scala Akka Persistence、`AbstractPersistentFSM`、ES + 双写 DB），要求逆向蒸馏为 co-arising 2.0 真源。正向蒸馏（PRD → 真源）请使用 `coarising-distill`。

## Mandatory Pre-Read（动笔前必读）

在编写任何 YAML 或 `.ears` 之前，**MUST 先读本仓库内兄弟 skill 的两份捆绑规范**（位于 `metarch-truthsrc/skills/coarising_distill/references/`）：

1. **`references/structures_and_bindings_schema.md`** — `structures/*.yaml` 的合法 schema（`exactTypes` 的 `scale`/`units`、`valueObjects`、`aggregates`、`readModels` 的 `source:`、`ports` 的 `callerKind`/`authz`、`externContracts` 等）与 `bindings/*-{effects,readside,testing}.yaml`。
2. **`references/ears_v2_grammar.md`** — EARS v2 语法（`slice`、`WHEN event`、`post:` 折叠、表达式、诊断错误码）。
3. 检查目标工作区 `truth/<context>/` 下已有的 starter 文件（由 `truthsrc init-v2` 创建），对齐命名与路径。

> 不要凭记忆猜测 YAML 键或 EARS 语法。编译器接受的一切以这两份规范为准。

## 核心铁律（不可违反）

1. **禁止整仓吞吐，必须垂直切片**：每次只处理 1 个核心聚合族或 1 条核心业务流（如 `Plan + Quota`，或单条 `purchase` 流水线），防止上下文过载与跨阶段语义漂移。
2. **锚点先行，拒绝凭空改写**：每一条进入 `truth/` 的字段、规则、错误码、幂等键，都必须先在 `docs/reverse-inventory/<slice>.md` 中挂载原代码的 `file:line` 锚点。
3. **问题空间与解空间物理切割**：
   - 严禁把 Spring/Play Controller 注解、MyBatis/jOOQ Mapper、MongoDB/JDBC Journal、Akka `PersistenceId`/`ActorRef`/Protobuf/Jackson/Lombok 写进真源。
   - 严禁把老代码"ES + 顺便写 DB"的镜像落库翻译成外部副作用（`bindings/*-effects.yaml`）。
   - 严禁重写流批一体跑批引擎（如 `BatchMaster`/`BatchWorker`/`Job`）；新解空间由 `monarch-core` / `monarch-persistence` 承接（编排层建模见 `coarising-saga-monarch` skill）。
4. **严禁绕路掩盖工具链缺口**：遇到真源语法无法表达的真实业务语义，或编译器/生成器报错时，**禁止偷偷降级或硬塞进手写区掩盖**，必须按三方归因协议记录进 `docs/reverse-inventory/gap-ledger.md`。
5. **Z3 严格门禁**：任何真源草稿在交付前必须通过 `v2_compile(strict: true)`；严禁在 Z3 未全绿前生成业务实现代码。
6. **低 Token 首查协议（严禁整文件读取 `canonical-v2.json`）**：编译后核对事件读写路径、策略目标、生命周期缺口或结构完整度时，**必须优先调用定向查询 CLI**（`truthsrc where-read --event <Event>`、`truthsrc which-aggregates --policy <Name>`、`truthsrc which-stories --aggregate <Name>`、`truthsrc state-matrix-v2 --root . --format human`、`truthsrc completeness-v2 --root . --format human`），禁止将整份 `.truthsrc/canonical-v2.json` 读入上下文。

## 遗留构件归仓判定矩阵

### A. 老版 `AbstractPersistentFSM` 四刀拆解法

| 原代码构件特征 | 判定归属 | 落盘目标 |
| :--- | :--- | :--- |
| 纯业务实体状态、命令守卫、事件折叠（如 `Plan`、`Reserve`、`QuotaRelease`） | 领域聚合 | `structures/*.yaml` + `behaviors/domain/*.ears` |
| 多阶段业务流水线（如 `purchase`/`recharge` 的 request→response→reconfirm→success/failure→notifyP2b） | 业务流水线 + 单笔分类规则 | 单笔状态/分类规则进 `behaviors/domain/*.ears`；阶段编排记录为 Pipeline 规约（对接 `monarch-core`/`monarch-persistence`，若 v2 缺 Emitter 记入 `gap-ledger.md`） |
| 纯调度/批处理引擎（如 `BatchMaster`、`BatchWorker`、`PreBatch`、`BatchItemCreation`、`Job`、`ReBatch`、`StateTimeout`、游标/快照） | **剥离（技术债）** | 写入 `inventory.md` 的「已剥离区」；仅提取其中的**业务规则**（如切批门槛、重批判定条件）进 Policy 或配置契约 |
| 外部系统交互与通知（如 `EAMS` FTP/XML、`P2B`、`QuotaService`、`SMS`） | 外部契约与集成 | `structures/*.yaml`（`externContracts`）+ `behaviors/application/*.integration.ears` + `bindings/*-effects.yaml`；FTP/XML 解析留给 `handwritten/` 适配器 |

> **幂等红线**：`PersistentMonarch` 仅保证已提交前缀阶段不重跑，提交前中断会重跑且不提供跨 JVM 恰好一次保证。老 FSM 中防重复扣款/防重复通知的**业务幂等键与去重校验**绝不可当作技术噪声丢弃，必须显式沉淀到 `bindings/*-effects.yaml` 与 `CallerContractSpec` 中。

### B. 双写 DB 表（MySQL / ORM）三类清洗法

| 表用途 | 处理动作 |
| :--- | :--- |
| 面向外部查询/对账/明细展示（如 `plan`、`history`、`error`、`channel_error`） | 提炼为 `structures/*.yaml` 中的 `readModels[*]`（只保留字段与驱动事件，丢弃 SQL/ORM） |
| 静态参考数据或业务参数（如 `bank`、`configuration`） | 提炼为只读外部端口（`externContracts`）或领域配置参数，不强建聚合 |
| 引擎过程表/状态镜像/防重队列表（如 `processing_plan`、`batch`、`item`、`job`、`backlog`、`sequence`、`sms_task`） | **直接剥离**，记入 `inventory.md`「已剥离区」 |

## 执行流程（五阶段）

### Phase 0 · 切片盘点与去噪（生成 `inventory.md`）

读取当前切片相关的源码与测试（包括 JUnit / Cucumber / akka-testkit），在 `docs/reverse-inventory/<slice>.md` 输出结构化盘点清单（不进入编译器，仅作锚点与人工核对）：

1. **领域名词与精确类型**：金额精度（scale/unit）、状态枚举、值对象、命令与事件（剔除 `replyTo`、序列号、审计时间戳等技术字段），附 `file:line`。
2. **业务规则清单**：逐条列出 `commandHandler` 的守卫分支（含精确比较符 `<` / `<=` 与错误码）和 `eventHandler` 的状态折叠逻辑，标注复杂度（L1 纯线性 vs L2 非线性/复杂计算），附 `file:line`。
3. **外部副作用与幂等契约**：调用的外部接口、幂等键组合、超时/UNKNOWN 态处理逻辑，附 `file:line`。
4. **已有行为基准（用于差分验证）**：提取原仓库对应测试（尤其是 Cucumber 场景）中的 `(InitialState, Command) -> (Accepted(Events) | Refused(Error))` 样例。
5. **已剥离技术债清单**：明确列出被丢弃的 FSM 引擎类、过程表、ORM/框架胶水及剥离理由。

### Phase 1 · 结构先行（垂直切片目录 + ≤ 250 行/文件）

推荐直接使用**垂直功能切片目录**（`truth/<context>/00-shared/` + `truth/<context>/slices/<nn>-<slice>/`，用 `truthsrc compile-v2 --truth-root truth/<context>` 单根编译），避免把多个聚合、读模型与外部契约堆进 600–1000 行的巨石 YAML：
- `00-shared/`：放 `context.struct.yaml`（`roles`/`compliance`/`nominalTypes`/`exactTypes`）与 `shared-vos.struct.yaml`。
- `slices/<nn>-<slice>/`：按职责拆为 `<agg>.agg.yaml`（1 聚合 1 文件）、`read-models.struct.yaml`、`ports-stories.struct.yaml`、`externs.struct.yaml`（单文件目标 **80–250 行**），同目录下放 `domain/*.ears`、`application/*.ears`、`readside.binding.yaml`、`effects.binding.yaml`。
- **防踩坑检查**：
  - 避免使用 Scala 保留字作为字段或类型名（防 `V2_RESERVED_IDENTIFIER`）。
  - 聚合声明自定义 `aliases` 时，必须显式包含 `state`。
- **暂停门禁**：将 `inventory.md` 摘要与切片结构文件呈现给用户确认名词与归仓边界，确认后再进入 Phase 2。

### Phase 2 · 行为与集成编排分层落盘

在对应切片目录下按正交子目录编写行为真源（亦兼容传统 `behaviors/{domain,application}/` 布局）：
- `slices/<nn>-<slice>/domain/*.ears`：写纯领域规则（Guard + `SHALL emit / refuse` + `post:` 状态折叠 + `axioms: ALWAYS` 不变量）。非线性计算或宿主算法显式标为 L2，绝不硬塞进 L1。
- `slices/<nn>-<slice>/application/*.story.ears`：写用例编排、鉴权与跨端口协调。
- `slices/<nn>-<slice>/application/*.integration.ears` 与 `effects.binding.yaml`：写事件驱动 Reactive Policy（`WHEN event <SrcAgg>.<SrcEvent> SHALL dispatch <TargetAgg>.<TargetCmd>`）、外部系统回调、超时/UNKNOWN 分支与幂等契约。

### Phase 3 · Z3 严格编译与「源码优先」排障分流

调用 MCP 工具 `v2_compile`（`strict: true`），或走 CLI 等价通道（推荐 `--truth-root` 单根编译）：

```bash
truthsrc compile-v2 \
  --truth-root truth/<context> \
  --out .truthsrc/canonical-v2.json \
  --db .truthsrc/knowledge.sqlite \
  --strict-lineage \
  --lang zh \
  --format human
```

遇到红灯时，按以下顺序严格分流：

1. **语法 / 越层 / 类型错误**：按 `file:line:col` 自行修复并重跑。
2. **Z3 报 `gap` / `conflict` / `dead-rule` / `invariant` 违规**：
   - **第一步（回查源码）**：立刻回到原 Java/Scala 源码检查是否漏读了 `if/else`、隐含前置校验或异常分支。若是漏读，补全真源并更新 `inventory.md` 锚点。
   - **第二步（原代码真缺口）**：若确认原生产代码本身就没处理该边界（如未判 `amount == 0` 或缺 `UNKNOWN` 分支），**绝不替用户猜测**，生成通俗业务语言的 **A/B 澄清卡** 交由用户拍板。
3. **血缘报错或表达式/生成器受限**：
   - 核对是否撞到已知表达力边界（如 M32 `Seq[VO]` 字段级 `sum(items.amount)` 或 `post:` 列表增量增删；M35 ReadSide 删除事件或多聚合合表；或 `monarch-core` Pipeline 发射缺口）。
   - 按「三方归因协议」登记到 `docs/reverse-inventory/gap-ledger.md`：
     - **Truth Source**：真源规约写错（修复真源）。
     - **Handwritten**：仅属隔离区实现或适配器（归入 `@cloze` / `handwritten/`）。
     - **Compiler / Generator (`metarch-truthsrc`)**：真源合法但编译/生成失败或表达力缺失（记录最小复现、原代码锚点与期望语义，上报研究台账）。

### Phase 4 · 投影签字与行为差分验证准备

`v2_compile(strict: true)` 全绿后：
1. 导出中文只读投影（`projections/ac/*.md` 与 `projections/tables/*.md`）供人工快速通读核对业务语义是否失真。
2. 生成代码与锁定预言机（`truthsrc generate-v2 --generator scala-cqrs-play-service-v2` + `truthsrc emit-tests-v2`），随后必须执行：
   - **行为差分对账**：将 Phase 0 从原仓库提取的 Cucumber/单测 `(InitialState, Command) -> Outcome` 序列，与锁定 ScalaTest 预言机逐条核对。
   - **真实构建验收**：除离线 `truthsrc verify-v2 --strict` 外，必须在 `generated-scaffold/` 下跑通真实 `sbt -batch stage`，捕获 ReadSide、Proto3 与 Guice 绑定中的真实编译问题，发现的暗道缺陷全部记入 `gap-ledger.md`。

## 启动模板（Kickoff Prompt）

用户启动一个切片时，可让用户发送（或代拟）如下指令，占位符按实际情况替换：

```text
请使用 coarising-reverse-distill skill，对 <LEGACY_REPO_PATH> 的切片 <N>（<聚合族或业务流描述>）做逆向蒸馏，产出到 truth/<context>/ 下：
1. Phase 0：只读取与该切片直接相关的 Controller/FSM/外部契约/表定义与测试，生成 docs/reverse-inventory/slice<N>-<name>.md，所有规则必须带 file:line 锚点，并明确列出剥离的技术债。
2. Phase 1：写出 truth/<context>/structures/<name>.yaml 后暂停，等我核对名词、金额精度和归仓边界。
3. 遇到真源表达力不足或工具链报错，不要绕路，直接按规范记录到 docs/reverse-inventory/gap-ledger.md。
```

切片选取原则：优先从**纯领域聚合**（如 Plan/Quota 类）切入，避开多阶段跑批 FSM 流水线，最快验证真源表达力；跑批流水线放到后续切片，等 Pipeline 规约与 Monarch 对接缝隙摸清后再做。
