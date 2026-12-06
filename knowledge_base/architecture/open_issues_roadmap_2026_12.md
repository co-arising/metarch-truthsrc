# `metarch-truthsrc` Open Issues 优先级评估与逐个消灭规划（#13–#18）

> **文档基准**：`metarch-truthsrc` `main` @ `0a804537`（2026-12-05 已推送远端 `origin/main`）  
> **适用范围**：GitHub 仓库 [co-arising/metarch-truthsrc](https://github.com/co-arising/metarch-truthsrc/issues) 当前全部 6 个 Open Issues（`#13`、`#14`、`#15`、`#16`、`#17`、`#18`）  
> **使用方式**：本文档用于后续**按序新开独立会话逐个讨论、拍板并消灭**这 6 个 Issue；每个 Issue 均附有“当前 `main` 实核修正”“前置决策清单”“建议落地切口”与“验收标准”。

---

## 1. 全景视图与依赖拓扑

这 6 个 Issue 并非孤立需求，而是构成 **4 条协同演进轨道**：

```mermaid
flowchart LR
  subgraph A["轨道 A：编译器自身质量闸门"]
    I17["#17 CRAP 门禁 Stage 0<br/>覆盖率+复杂度基线冻结"] --> I16["#16 自身 JS 变异门禁<br/>收口第三道闸门"]
  end

  subgraph B["轨道 B：需求/真源完备性"]
    I13["#13 完备性三层<br/>L1 只读报告 → L2 盲回译 → L3 后置"]
  end

  subgraph C["轨道 C：生成 Scala 静态质量"]
    I14["#14 五层静态检查规范<br/>阈值定案 + 生成器清理"] --> I15["#15 随生成项目交付<br/>scaffold 落地 + CI 重生成对账"]
  end

  subgraph D["轨道 D：高层不确定性转换器"]
    I18["#18 高层反馈环路蓝图<br/>Brownfield 蒸馏 + Agent 互审实验"]
  end

  I17 -.为后续改造立护栏.-> I13
  I17 -.为后续改造立护栏.-> I14
  I13 -.提供模型层转换器样本.-> I18
  I15 -.提供代码层转换器样本.-> I18
  I16 -.提供工具链自身转换器样本.-> I18
```

---

## 2. 优先级排序总览（建议逐个消灭顺序）

| 执行序 | 优先级 | Issue | 标题摘要 | 核心价值与排序理由 | 依赖关系 | 预估工作量 |
| :---: | :---: | :---: | :--- | :--- | :--- | :---: |
| **1** | **P0** | **#17** | `truthsrc` 自身 CRAP 门禁（Stage 0 基线冻结 + 去 `--quiet`） | **护栏先行**。后续推进 `#13`/`#14`/`#15` 都会改动 `metarch-truthsrc` 核心代码；先冻结 `0a804537` 的覆盖率 + 复杂度基线并启用新代码 `CCN ≤ 20`，防止边修边增债；且 Phase 2 瘦身后成本远低于原估。 | 无前置 | 1 会话 |
| **2** | **P0** | **#13** | 完备性三层（先做 L1 只读报告 + L2 盲回译；L3 拆后置） | **直接击中业务最高频痛点（静默漏需求 / 漏路由 / 漏规则）**。`lib/v2/lineage.mjs` 已有 10+ 项血缘检查底座，L1 报告投入极低、立刻可暴露客户项目结构性缺口；L2 恢复 `coarising_distill` 盲回译。 | 建议在 `#17` Stage 0 之后 | 1–2 会话（L1/L2 分步） |
| **3** | **P1** | **#14** | 生成 Scala 五层静态检查规范与阈值定案 | **`#15` 的硬前置**。必须先拍板 5 层工具配置、参数个数门禁作用域（避免生成构造器/控制器误杀），并清理生成器自身的 `Any` 与重复字面量，否则 `#15` 落地首日全红。 | 建议在 `#17` Stage 0 之后 | 1 会话 |
| **4** | **P1** | **#15** | 静态检查随生成项目交付 + 生成器 CI 重生成对账 | **把 `#14` 变成不可绕过的机械门禁**。接入 `project-scaffold.mjs`（而非已退役的 `scaffold-static`）并在 `co_arising_v2_ci.yml` 增加参考服务重生成 + 静态检查 job。 | **强依赖 `#14`** | 1 会话 |
| **5** | **P1/P2** | **#16** | 收口 `truthsrc` 自身第三道闸门：JS 变异门禁 | `#17` 已覆盖 `#16` 的前两道闸门（覆盖率 + 复杂度）；`#16` 剩余核心增量为 `lib/v2/`、`lib/ears/` 核心编译器的 JS 变异测试，待 `#17` 稳定后上线，控制 CI 耗时。 | **依赖 `#17`** | 1 会话 |
| **6** | **P2** | **#18** | 高层反馈环路：不确定性转换器清单与实验（Brownfield + Agent 互审） | **元方法论与实证研究**。站在 `#13`–`#17` 之上盘点“尚无闭环的不确定性”，并做 Brownfield 蒸馏闭环 / Agent-to-Agent 领域事件互审对照实验；等下层机械闸门就位后收口，证据更扎实。 | 建议参考 `#13`–`#17` 落地产物 | 1 调研/实验会话 |

---

## 3. 代码基线实核修正（避坑必读）

6 个 Issue 中 `#14`–`#17` 编写时参照的是 **Phase 2 退役前的旧主干（`20230db`）或无 Scala 工具链的临时 VM**。在当前 `main` @ `0a804537` 上实测后，发现以下 **4 处重大事实差异**，新开会话前务必先对齐，避免沿用过时前提：

1. **仓体规模已大幅瘦身（影响 `#16`、`#17`）**：
   - Phase 2（`2bd22510`）已移除约 138k LOC 遗留代码：`lib/validate.mjs`（原最坏 CCN 358）、`src/`、`emitter/`、`generators/scaffold-static/`、`.github/workflows/ci.yml` **均已不存在**。
   - 当前活跃代码为 **126 个核心 JS/MJS 源码文件**（`lib/`、`bin/`、`tools/`、`generators/`、`mcp/`）与 **44 个测试文件**（含 38 个 `test/v2-*.test.mjs`）；唯一 CI 工作流是 `.github/workflows/co_arising_v2_ci.yml`。
   - 原 `#17` 提到的“唯一真失败”（`test/v2-projection-matrix.test.mjs` 缺少 `V2_PRD_SPAN_GAP` 等 4 个错误码）**当前已不存在**，`test:v2` 在 `0a804537` 上实跑 **202/202 全绿**。
   - 当前 `main` 实测 `npx eslint .`（不带 `--quiet`）：共检查 **172 个文件，0 errors，590 warnings（分布在 84 个文件）**，明细：`complexity` 209、`sonarjs/cognitive-complexity` 194、`max-depth` 160、`max-params` 17、`sonarjs/no-collapsible-if` 10。
   - **结论**：`#17` 必须在 `0a804537`（带 Scala 2.13 + Z3 的全绿 CI 子集）重新采基线，不能直接抄旧的 `52.87% / 14,508 函数 / 179 个 CCN>30` 数字。

2. **`#15` 静态脚手架路径已迁移**：
   - 原文假设的 `generators/scaffold-static/` 已退役，且 `play-scaffold/` 属于旧 `scala` onion 目标；当前 `scala-cqrs-play-service-v2` 的 `build.sbt` 与 `project/plugins.sbt` 由 `lib/v2/targets/scala-play/families/project-scaffold.mjs` 发射。
   - `appssv-v2/.github/workflows/ci.yml` **已存在**（8.8KB），并非“无 CI 目录”。

3. **`#14` 中的 `Any` 现状需按全量重新统计**：
   - `lib/v2/codegen/scala.mjs`、`onion-scala.mjs`、`test-emitter/interfaces-http.mjs`、`scala-scalatest.mjs` 四文件中 `: Any` / `[String, Any]` 实际共命中 **53 处**（主要是 `Map[String, Any]` 快照/载荷容器），设计 WartRemover `Any` 规则时需明确是否允许接口层 `Map[String, Any]` 或划定排除目录（如仅对 `domain/`、`application/` 强制零 `Any`）。

4. **`#13` Layer 1 已有强力现成底座**：
   - `lib/v2/lineage.mjs` 已具备 10+ 项结构完备性检查（`V2_LINEAGE_UNSPECIFIED_COMMAND`、`V2_LINEAGE_UNUSED_PRODUCES`、`V2_LINEAGE_UNEMITTED_EVENT`、`V2_LINEAGE_DEAD_STATE_FIELD`、`V2_LINEAGE_WRITE_ONLY_STATE_FIELD`、`V2_LINEAGE_UNWRITTEN_STATE_FIELD`、`V2_LINEAGE_UNSOURCED_READMODEL_FIELD`、`V2_LINEAGE_UNSPECIFIED_STORY`、`V2_LINEAGE_BLANKET_WAIVER`、`V2_LINEAGE_WAIVER_INFLATION`）；同时独立分支 `feat/v2-journey-unplaced-story-gate`（`43014a34`）已实现未归旅程故事检测。
   - `skills/coarising_distill/` 中确实已无“盲回译（blind back-translation）”章节（grep 0 命中），`#13` Layer 2 需要重新设计恢复。

---

## 4. 逐个 Issue 详细执行卡片（供新会话直接开干）

### 卡片 1（P0 · 第 1 顺位）：`#17` — `truthsrc` 自身 CRAP 门禁（Stage 0 基线冻结）

- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/17>
- **目标**：先立机械护栏——冻结 `main` @ `0a804537` 的覆盖率与复杂度基线，禁止新增复杂度债与覆盖率倒退，为后续 `#13`–`#15` 改造保驾护航。
- **新会话必须先拍板的 3 个问题**：
  1. 复杂度工具是否直接采用 **Node 零依赖方案（复用 ESLint 现有 `complexity` + `cognitive-complexity` JSON 输出）**，还是在 CI 额外安装 Python `lizard 1.26.1`？（本机当前未装 `lizard`，而 ESLint 已内置 209+194 条精确函数级复杂度数据）
  2. Stage 0 覆盖率采集范围：以 `test:ears + test:v2`（快速，CI Ring 2）还是再加 `test:acceptance-v2`（Ring 3）为准？
  3. Stage 1 爬坡步长（维持原议题待定项：一次跳 +15pt 还是每 2 周 +5~10pt 棘轮）。
- **核心改动落点**：
  - 新增 `tools/crap-gate.mjs` + `tools/crap-baseline.json`（仅人工/显式命令更新）
  - `package.json` 新增 `test:coverage`、`crap` 脚本；`eslint.config.mjs` 去掉 `--quiet` 吞警告行为（配齐基线豁免清单，新/改函数 `CCN ≤ 20` 报 error）
  - `.github/workflows/co_arising_v2_ci.yml` 增加阻断式 `npm run crap` 步骤（无 `continue-on-error`）
- **完成标准**：`run-ring.sh truthsrc pre-pr` 与新增 `npm run crap` 全绿；注入一个 CCN > 20 新函数或覆盖率下降时门禁必红（反假绿实证）。

---

### 卡片 2（P0 · 第 2 顺位）：`#13` — 完备性三层（L1 只读报告 + L2 盲回译；L3 后置）

- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/13>
- **目标**：把“未写入真源的隐性缺口”变成有名称、有数量、有责任人的可见清单（No Silent Gaps）。
- **建议拆分策略（避免一锅炖）**：
  - **Phase 13A（1 会话）— Layer 1 只读完备性报告**：
    - 复用 `lib/v2/lineage.mjs` + `lib/v2/codegen/onion-routes.mjs`（含 `deriveStoryHttpRoutes`、`deriveStateApiRoutes`），新增只读命令或 `compile-v2` / `signoff` 产物 `completeness-report.json/.md`，列出：
      - Command ↔ Slice 覆盖矩阵
      - Event ↔ Produces ↔ Fold ↔ Subscriber 矩阵
      - State Field 读/写/孤岛矩阵
      - Story ↔ Slice ↔ Journey 矩阵
      - **ReadModel ↔ 可达 HTTP 路由矩阵**（顺带覆盖客户现场 29 个读模型无路由的同类盲区）
      - Waiver 明细与风险分类
    - 在 `appssv-v2` 与 `bank-wealth-demo` 两个真实仓试跑验证，不引入阻断门禁。
  - **Phase 13B（1 会话）— Layer 2 盲回译（Blind Back-Translation）**：
    - 在 `skills/coarising_distill/` 恢复 Phase 2.5 盲回译协议：仅从编译后的 `canonical-v2.json` / `truth/` 反向生成业务 PRD 摘要（严格隔离原 PRD），再逐句与原 PRD 做差集审计，产出候选遗漏需求清单。
  - **Phase 13C（单独拆 Issue / 后置）— Layer 3 状态×事件穷举**：
    - 依赖 `DEF-21`（fold 一等函数化与有限状态枚举），不阻塞 13A/13B 交付与关闭主线。
- **新会话必须先拍板的 2 个问题**：
  1. Layer 1 是否顺带纳入“读模型无路由（`V2_READMODEL_NO_ROUTE` 告警/报告项）”与合并 `feat/v2-journey-unplaced-story-gate`（`43014a34`）的 `unplacedStories`？
  2. Layer 1 首个试点项目选 `appssv-v2` 还是 `bank-wealth-demo`（或两者并跑）？

---

### 卡片 3（P1 · 第 3 顺位）：`#14` — 生成 Scala 五层静态检查规范与生成器清理

- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/14>
- **目标**：敲定生成 Scala 服务的五层静态检查规则（Compiler `-Werror/-Xlint`、WartRemover、Scapegoat + Scalafix + scalafmt、`check-magic-literals.mjs`、复杂度门禁），并清理生成器自身发出的低级坏味道，确保新生成项目首日即可全绿通过。
- **新会话必须先拍板的 4 个问题**：
  1. **分层豁免边界**：`domain/` 与 `application/` 严格零 `Any` / `Throw` / `Var`；`interfaces/` 与 `infrastructure/` 是否允许 Play/JSON 边界必需的 `Map[String, Any]` 与 DI 多参构造器？
  2. **参数个数门禁作用域（Layer 5 `params ≤ 3`）**：生成器的 `AggregateStateController`（每聚合一个 loader 参数）、`Entity.State` case class、以及多参数业务命令是否豁免，只对普通方法/手写 `@cloze` 生效？
  3. **字符串字面量策略**：业务状态枚举是否强制由生成器统一发 `sealed trait` / `object` 常量，错误码/HTTP 路径字面量如何进 `allow.json`？
  4. **Scala 2.13.14 插件版本实测**：结合 `build.sbt` 现有 `Play 2.8.18 + Scala 2.13.14 + ScalaPB + Scoverage` 实跑一次 `sbt compile; scapegoat; scalafixAll --check`，验证零依赖冲突。
- **核心改动落点**：
  - 冻结五层规则配置模板与 `check-magic-literals.mjs`
  - 修复生成器中在严格门禁下触发红灯的发射代码（如 `domain/` / `application/` 内残留 `Any`、未使用 import、scalafmt 格式漂移等）
- **完成标准**：在 `init-v2` 生成的 starter 服务上跑通完整五层静态检查命令且 0 错误；同步确认 `appssv-v2` 隔离副本的基线报告。

---

### 卡片 4（P1 · 第 4 顺位）：`#15` — 静态检查随生成项目交付 + 生成器 CI 重生成对账

- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/15>
- **目标**：把 `#14` 冻结的静态检查套件打进每一个由 `scala-cqrs-play-service-v2` 生成的服务，并在 `metarch-truthsrc` 自身 CI 中增加“参考服务重生成 + 静态检查”防回归闸门。
- **新会话必须先拍板的 3 个问题**：
  1. **覆盖策略**：静态检查配置（`checks.sbt`、`.scalafix.conf`、`.scalafmt.conf`、检查脚本）由 `generate-v2` 托管覆写（推荐），仅 `allow.json` 归项目手写隔离区？
  2. **CI 模板落位**：是否随 `init-v2` 产出 `.github/workflows/ci.yml`（不覆写存量项目如 `appssv-v2` 已有 workflow），JDK 统一钉在 **JDK 17**（与 `co_arising_v2_ci.yml` 一致）？
  3. **生成器 CI 重生成对账目标**：在 `co_arising_v2_ci.yml` 里对 `init-v2` starter（含 `stateApi` 开/关）跑五层静态检查，是否再加一个提交态参考真源做 diff 对账？
- **核心改动落点**：
  - `lib/v2/targets/scala-play/families/project-scaffold.mjs`（发射 `checks.sbt`、插件、`.scalafix.conf`、`.scalafmt.conf` 及静态脚本）
  - `lib/v2/init-v2.mjs`（初始化 `allow.json` 与可选 `.github/workflows/ci.yml`）
  - `.github/workflows/co_arising_v2_ci.yml`（新增生成物静态检查与重生成对账 job）
- **完成标准**：`init-v2` 生成项目开箱自带五层静态检查并一次跑绿；`co_arising_v2_ci.yml` 新增 job 具备真实阻断能力。

---

### 卡片 5（P1/P2 · 第 5 顺位）：`#16` — 收口 `truthsrc` 自身第三道闸门（JS 变异测试）

- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/16>
- **说明**：`#17` 完成后，`#16` 的覆盖率门禁与复杂度门禁即已闭环，本卡片聚焦剩余的 **第三道闸门：对 `truthsrc` 自身 JS 代码的变异测试**。
- **新会话必须先拍板的 2 个问题**：
  1. **首期作用域**：先圈定最关键的确定性核心（`lib/ears/smt-encoder.mjs`、`lib/v2/first-hit-witness.mjs`、`lib/v2/structure-loader.mjs`、`lib/v2/codegen/onion-routes.mjs`、`lib/v2/targets/scala-play/endpoint-authz-spec.mjs`），还是全 `lib/v2/`？
  2. **工具选型**：引入 StrykerJS（`--incremental` / diff 模式）还是写零依赖轻量 JS 变异门禁（复用 `lib/v2/mutation-gate.mjs` 思路）？
- **完成标准**：输出首期作用域的真实变异杀死率基线，并在 `co_arising_v2_ci.yml`（或 nightly + PR diff）落地可阻断的变异门禁，关闭 `#16`。

---

### 卡片 6（P2 · 第 6 顺位）：`#18` — 高层反馈环路与不确定性转换器蓝图

- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/18>
- **目标**：在 `#13`–`#17` 实战之后，系统性盘点整条流水线中“尚未被机械转换器覆盖的不确定性”，并完成至少一个高层环路的设计与实证。
- **交付物（严格对齐 `#18` Acceptance）**：
  1. **全链路不确定性转换器总表**：覆盖 PRD → Distill → Truth/EARS → Z3 → Codegen → Handwritten Cloze → Runtime E2E 每一段，标注已有转换器（含 `#13`–`#17`）或“尚无闭环”。
  2. **二选一或双设计**：
     - **Brownfield Distill Loop**：定义输入、机械校验器（如编译 + 血缘 + 运行时行为对照）、失败回流与收敛条件；
     - **Agent-to-Agent Domain Review Loop**：针对已通过 Z3 一致性的 `.ears` 事件/聚合边界，设计独立评审 Agent 协议（反模式清单：如把“用户登录”写成领域事件、支付拆分错位等）。
  3. **实证实验报告**：在真实真源样本（如 `appssv-v2` 或 `timed-box-brownfield`）上跑对照实验，用量化召回/误报证据回答“Agent-to-Agent 评审能否在无人工介入下收敛”。

---

## 5. 新开会话启动提示模板

后续每开一个新会话，只需说明目标 Issue 编号并指向本文档，例如：

- `阅读 knowledge_base/architecture/open_issues_roadmap_2026_12.md 的卡片 1（#17），我们先对齐那 3 个前置决策，然后按六环契约落地 Stage 0。`
- `阅读 knowledge_base/architecture/open_issues_roadmap_2026_12.md 的卡片 2（#13），先讨论 Phase 13A（Layer 1 只读完备性报告）的字段口径和试点仓库。`
- `阅读 knowledge_base/architecture/open_issues_roadmap_2026_12.md 的卡片 3（#14），先拍板 4 个阈值/豁免问题并清理生成器侧违例。`
