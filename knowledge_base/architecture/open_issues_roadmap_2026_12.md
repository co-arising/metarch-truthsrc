# `metarch-truthsrc` Open Issues 优先级评估与逐个消灭规划（#13–#26）

> **文档基准**：`metarch-truthsrc` `main` @ `5ebae856`（2026-12-06 已推送远端 `origin/main`）  
> **适用范围**：GitHub 仓库 [co-arising/metarch-truthsrc](https://github.com/co-arising/metarch-truthsrc/issues) `#13`–`#26` 共 14 个 Issue（已关闭 2 个：`#16`、`#17`；阶段完成 1 个：`#13` 13A/13B 已落地、13C 后置；待消灭 Open 11 个：`#14`、`#15`、`#18`、`#19`、`#20`、`#21`、`#22`、`#23`、`#24`、`#25`、`#26`）  
> **使用方式**：本文档用于按序逐个讨论、拍板并消灭所有 Open Issues；每张执行卡片均附有“当前 `main` 实核修正”“前置决策清单”“建议落地切口”与“验收标准”。

---

## 1. 全景视图与 5 条协同演进轨道

14 个 Issue 构成 **5 条协同演进轨道**：

```mermaid
flowchart LR
  subgraph A["轨道 A：编译器自身质量与架构闸门"]
    I17["#17 CRAP 门禁<br/>CLOSED · 0 CCN>20 · 0 CRAP>30"] --> I16["#16 JS 变异门禁<br/>CLOSED · Tier1 90% · 3层自动触发"]
    I16 --> I23["#23 禁止借口注释门禁<br/>0 存量债务 · Day-1 Error"]
    I16 --> I19["#19 深模块与依赖分层门禁<br/>117 lib/*.mjs · 0 循环 · 0 逆向边"]
    I16 --> I25["#25 显式禁令清单统一门禁<br/>单适配器 · 无??? · 域纯净度"]
  end

  subgraph B["轨道 B：需求/真源完备性与低 Token 查表"]
    I13A["#13 完备性 L1/L2<br/>13A+13B DONE · 13C 后置"] --> I26["#26 真源小查询 CLI<br/>where-read / which-aggregates / which-stories"]
    I13A --> I22["#22 ReadModel rationale 4字段<br/>question / decision / actor / events"]
  end

  subgraph C["轨道 C：生成 Scala 静态质量"]
    I14["#14 五层静态检查规范<br/>WartRemover / Scapegoat / Scalafix / 字面量"] --> I15["#15 随生成项目交付<br/>project-scaffold + CI 重生成对账"]
    I25 -.Scala 侧对齐.-> I14
  end

  subgraph E["轨道 E：故事晋升 → 可执行 Demo → 释后 Fuzz"]
    I20["#20 晋升保留事件序列与命令风暴<br/>Role×Stage 矩阵槽位"] --> I21["#21 Feature-map Demo Skill<br/>Role×Stage + Gherkin 执行 + 验收页"]
    I22 -.提供为何为空的因果链.-> I21
    I26 -.免全树重读查表.-> I21
    I21 --> I24["#24 释后真实用户 Fuzz 环路<br/>现有驱动接发布后 Job + 自动提 Issue"]
  end

  subgraph D["轨道 D：高层不确定性转换器元蓝图"]
    I18["#18 高层反馈环路蓝图<br/>全链路转换器总表 + Brownfield/互审实证"]
  end

  I13A -.模型层转换器.-> I18
  I15 -.代码层转换器.-> I18
  I21 -.运行验证层转换器.-> I18
  I26 -.查询压缩转换器.-> I18
```

---

## 2. 状态总览与优先级排序（按投入产出比与依赖序）

| 状态 | 执行序 | 优先级 | Issue | 标题摘要 | 核心进展 / 排序理由 | 依赖关系 | 预估工作量 |
| :---: | :---: | :---: | :---: | :--- | :--- | :--- | :---: |
| **DONE** | — | P0 | **#17** | `truthsrc` 自身 CRAP 门禁 | **已关闭**（`acdc5459` / `643c33fd`）：305/305 PASS，Line **94.95%**，Branch **74.79%**，**0 `CCN > 20`**，**0 `CRAP > 30`**，ESLint `--max-warnings 0` 锁定。 | — | 已完成 |
| **DONE** | — | P1 | **#16** | `truthsrc` 自身第三道闸门（JS 变异测试） | **已关闭**（`643c33fd`）：零依赖 AST JS 变异门禁，Tier 1 基线冻结 **90.00%（234/260）**，CI PR diff + `run-ring.sh` + `.githooks/pre-push` 三层自动阻断。 | — | 已完成 |
| **PARTIAL** | — | P0 | **#13** | 完备性三层（L1 只读报告 + L2 盲回译；L3 后置） | **13A（`42f29b9f`）+ 13B（`5ebae856`）均已落地并试点**：`completeness-v2` + `signoff/completeness-report.{json,md}`（appssv 23 缺口 / bank 17 缺口）；`back-translate-v2` + `signoff/blind-prd-draft.md` + `skills/coarising_distill/` 盲回译协议。仅 **13C（状态×事件穷举）** 受 `DEF-21` 与 `#20` 阻塞后置。 | 13C 依赖 `DEF-21` + `#20` | 13A/13B 已完成 |
| **OPEN** | **1** | **P0** | **#26** | 真源小查询 CLI（`where-read` / `which-aggregates` / `which-stories`） | **极高 ROI、零前置、立刻降 Token 2–3x**。直接复用 `canonical-v2.json` 索引，单行/短 JSON 回答“事件在哪被读回 / 策略触及哪些聚合 / 聚合归属哪些故事”，同步支撑 `#21`/`#22`。 | 可直接开工 | 0.5 会话 |
| **OPEN** | **2** | **P1** | **#23** | 禁止“借口注释”的确定性 Lint 门禁 | **极快闭环、当前 `main` 实测 0 存量命中**。直接在 `tools/lint.mjs` 落地可配置禁止短语门禁（`暂时` / `先绕过` / `以后再说` / `workaround` / 无 Issue 号裸 `TODO`），白名单豁免 `@knowledge` / `@cloze` / `TODO(intent)`。 | 无前置 | 0.5 会话 |
| **OPEN** | **3** | **P1** | **#19** | `truthsrc` 自身深模块与依赖分层门禁 | **当前 `main` 实测 117 个 `lib/*.mjs`、0 循环依赖、0 逆向边**。先落地模块宽/深度统计 + `lib/` 分层 DAG & 零循环门禁（锁死现行干净拓扑），再分小切片深模块重构大文件。 | 已满足 `#17`/`#16` | 0.5–1 会话 |
| **OPEN** | **4** | **P1** | **#25** | 显式禁令清单统一门禁（单 HTTP 适配器 / 无 `???` / 域纯净度） | 与 `#14`/`#23`/`#19` 同属机械防线：`tools/lint.mjs` 已有单 HTTP 适配器不变量，补齐统一禁令注册表（生成/手写 Scala 域层禁直连 DB、非 `@cloze`/`MANUAL` 禁 `???`、domain/application `throw`/`require` 审计与可选阻断）。 | 与 `#14` 协同 | 0.5–1 会话 |
| **OPEN** | **5** | **P1** | **#22** | ReadModel 承载设计理由 `rationale`（query-first ADR 4 字段） | 给 `readModels` 增加可选 `rationale: { question, decision, actor, sourceEvents }` 槽位，在 `completeness-v2`、`where-read`（`#26`）与 `signoff/lineage.md` 中透出，消除“只见名词不见因果”的盲区。 | 与 `#26` 协同 | 0.5–1 会话 |
| **OPEN** | **6** | **P1** | **#14** | 生成 Scala 五层静态检查规范与生成器清理 | **`#15` 的硬前置**。敲定 Compiler `-Werror/-Xlint`、WartRemover、Scapegoat + Scalafix + scalafmt、`check-magic-literals.mjs`、参数个数作用域，并清理生成器 53 处 `: Any` 中的域/应用层泄漏。 | 建议与 `#25` 规则对齐 | 1 会话 |
| **OPEN** | **7** | **P1** | **#15** | 静态检查随生成项目交付 + 生成器 CI 重生成对账 | 将 `#14` 套件接入 `lib/v2/targets/scala-play/families/project-scaffold.mjs`（非已退役 `scaffold-static`）并在 `co_arising_v2_ci.yml` 增加参考服务重生成 + 静态检查 job。 | **强依赖 `#14`** | 1 会话 |
| **OPEN** | **8** | **P1** | **#20** | 晋升保留故事线：事件序列 + 命令风暴 + Role×Stage 矩阵 | 解决 inbox 晋升到 `truth/` 时丢失“事件时序 + 命令风暴 + Role×Stage×ReadModel”叙事层的问题；为 `#21`（Demo Skill）与 `#13` 13C（状态×事件穷举）提供树上真源输入。 | 需对齐槽位 Schema | 1–2 会话 |
| **OPEN** | **9** | **P1** | **#21** | Feature-map Demo Skill（Role×Stage 地图 + 可执行 Gherkin Demo + 验收页） | 通用能力（不硬编码单一业务上下文）：从真源生成 Role×Stage 地图，驱动已生成的 Gherkin 针对真实 API 执行“每写必读回”，首失败即停并产出独立证据验收页。 | 依赖 `#20` + `#22` + `#26` | 1–2 会话 |
| **OPEN** | **10** | **P2** | **#24** | 释后真实用户 Fuzz 环路（自动提修复 Issue、人工裁决） | `tools/diff-fuzz-v2.mjs`、`stateful-trace-fuzz-v2.mjs`、`e2e-play-smoke.mjs` 驱动已就绪；本项负责补发布后 CI Job 接线 + 失败自动生成带复现步骤/期望读回的 Fix Issue Skill（严禁自动合并）。 | 受益于 `#21` + `#22` | 1 会话 |
| **OPEN** | **11** | **P2** | **#18** | 高层反馈环路与不确定性转换器蓝图（Brownfield + Agent 互审实证） | 元方法论与实证研究：站在 `#13`–`#26` 之上汇总全链路不确定性转换器总表，并完成 Brownfield 蒸馏闭环 / Agent-to-Agent 领域事件互审的量化对照实验。 | 汇总 `#13`–`#26` 产物 | 1 调研/实验会话 |

---

## 3. 代码基线实核修正（避坑必读，基准 `5ebae856`）

在当前 `main` @ `5ebae856` 实测后，以下 **6 处代码事实**必须作为后续各 Issue 的唯一真源（不得沿用旧 Issue 正文中的过时数字）：

1. **`#16` 与 `#17` 均已收口关闭，全仓基线远超旧数据**：
   - 当前活跃范围：**120 个产品文件 + 13 个工具文件（5,208 函数）**，`test:ears` 15/15 + 全量 CRAP **305/305 PASS（64 测试文件，0 失败）**，Line **94.95%**、Branch **74.79%**、**0 `CCN > 20`**、**0 `CRAP > 30`**、ESLint `--max-warnings 0` 0 警告。
   - Tier 1 JS 变异基线冻结 **90.00%（234/260）**，增量 `--diff origin/main`（≥80%）已接入 CI、`run-ring.sh` 与 `.githooks/pre-push`。
2. **`#19` 原文引用了 `20230db` 的过时数字（235 文件 / `lib/validate.mjs` CCN 358）**：
   - `main` @ `5ebae856` 实测：`lib/**/*.mjs` 共 **117 个文件**（`lib/validate.mjs` 与 `lib/v2/bridge/` 已不存在），当前最大 5 文件为：`lib/products/contract-schemas.mjs`（3,197 行）、`lib/v2/structure-loader.mjs`（2,695 行）、`lib/v2/targets/scala-play/scala-domain.mjs`（1,730 行）、`lib/ears/smt-encoder.mjs`（1,708 行）、`lib/v2/atlas-viewer.mjs`（1,478 行）。
   - 依赖拓扑实测：**0 个循环依赖（Cycles=0）**，**0 条逆向边进入 `lib/v2/`**（`root`/`layout`/`ears`/`workshop` 均无出边，`derivation → layout`，`products → root`，`saga → products/root`，`execution → saga/products/root`，`v2` 仅向下消费）。
3. **`#23`（借口注释）在当前 `main` 实测 0 命中**：
   - 扫描 `lib/`、`bin/`、`tools/`、`generators/`、`mcp/` 全部 JS/MJS 文件，针对 `暂时` / `先绕过` / `以后再说` / `workaround` / `hack for now` / `fix later` / 无 Issue 号裸 `TODO`（排除 `@knowledge` / `@cloze` / `TODO(intent)`）命中 **0 处**——可直接 **Day-1 Error** 上线，无历史债务。
4. **`#25`（禁令清单）已有部分底座在 `tools/lint.mjs`**：
   - `PLAY_RUNTIME_INVARIANTS` 已在 `tools/lint.mjs` 锁定“单 HTTP 适配器”（禁止回潮 `PlayHttpBridge` / `HttpRouter` / `OnionBootstrap`）；`#25` 剩余增量是将“禁令清单”收敛为显式单一规则源，并补齐生成/手写 Scala 侧的 `???`（非 `@cloze`/`MANUAL`）、域层禁直连 DB、`throw`/`require` 审计规则。
5. **`#15` 静态脚手架路径已迁移**：
   - `generators/scaffold-static/` 已退役；当前 `scala-cqrs-play-service-v2` 的 `build.sbt` 与 `project/plugins.sbt` 由 `lib/v2/targets/scala-play/families/project-scaffold.mjs` 发射；`appssv-v2/.github/workflows/ci.yml` 已存在（8.8KB）。
6. **`#14` 的 `: Any` 实测现状**：
   - `lib/v2/codegen/scala.mjs`、`onion-scala.mjs`、`test-emitter/interfaces-http.mjs`、`scala-scalatest.mjs` 四文件共命中 53 处 `: Any` / `[String, Any]`（主要在接口/测试 JSON 映射边界），需明确 `domain/` + `application/` 零 `Any` 与接口层边界策略。

---

## 4. 逐个 Issue 执行卡片（最新状态）

### 已完成归档：`#17`（CLOSED）与 `#16`（CLOSED）
- **`#17`**：`tools/crap-gate.mjs` + `tools/crap-baseline.json` + ESLint Tier 1/2 收紧（`acdc5459`），`0 CCN > 20`、`0 CRAP > 30`。
- **`#16`**：`tools/js-mutation-{ast,hooks,register,bail-reporter,gate}.mjs` + `tools/js-mutation-baseline.json`（`643c33fd`），Tier 1 基线 **90.00%（234/260）**，CI + `run-ring.sh` + `.githooks/pre-push` 自动执行。

---

### 进行中（13A + 13B 已完成，13C 后置）：`#13` — 完备性三层
- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/13>
- **已完成**：
  - **Phase 13A（`42f29b9f`）**：`lib/v2/completeness.mjs` + `truthsrc completeness-v2` + `signoff/completeness-report.{json,md}`（6 张覆盖矩阵 + Open Debt + 具名缺口清单；试点 `appssv-v2` 23 缺口、`bank-wealth-demo` 17 缺口；diff 变异杀死率 87.03%）。
  - **Phase 13B（`5ebae856`）**：`lib/v2/back-translation.mjs` + `truthsrc back-translate-v2`（Mode A 零泄漏盲回译草稿 + Mode B 中英文逐句差集审计表）+ `signoff/blind-prd-draft.md` + `skills/coarising_distill/references/blind_back_translation.md` & `SKILL.md` Phase 3.2（diff 变异杀死率 86.18%）。
- **剩余**：**Phase 13C（Layer 3 状态×事件穷举）** 依赖 `DEF-21`（fold 一等函数化与有限状态枚举）及 `#20`（事件序列晋升），不阻塞主线。

---

### 卡片 1（P0 · 第 1 顺位）：`#26` — 真源小查询 CLI（止血 Agent 全树重读）
- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/26>
- **目标**：提供一组只读、零副作用的单问题查表子命令，问一个问题返回一行（或短 JSON），替代 Agent 每轮重读整棵真源树：
  - `truthsrc where-read --event <Event> [--canonical <file> | --root <dir>] [--format line|json]`：事件 → 订阅 ReadModel + 映射字段 + fold 状态字段 + 可达 HTTP 路由 + 所属测试文件/规则 ID +（若存在 `#22`）`rationale`。
  - `truthsrc which-aggregates (--policy <Name> | --story <Name>) [--canonical <file> | --root <dir>] [--format line|json]`：策略/故事 → 触发事件与 dispatch 触及的聚合/命令清单。
  - `truthsrc which-stories --aggregate <Agg> [--canonical <file> | --root <dir>] [--format line|json]`：聚合 → 涉及它的所有应用层 Story、Journey 阶段与 HTTP 入口。
- **核心落地切口**：`lib/v2/query-cli.mjs` + `lib/v2/cli.mjs` + `bin/truthsrc.js` + `lib/v2/surface-registry.mjs` + `test/v2-query-cli.test.mjs`。
- **完成标准**：在 `appssv-v2` 与 `bank-wealth-demo` 上实测单行输出精准命中；全量 `pre-pr` + 增量 JS 变异 ≥ 80%。

---

### 卡片 2（P1 · 第 2 顺位）：`#23` — 禁止“借口注释”的确定性 Lint 门禁
- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/23>
- **目标**：拦截注释中的绕过辩解语（`暂时` / `先绕过` / `以后再说` / `workaround` / `hack for now` / `fix later` / 未挂 `#<issue>` 的裸 `TODO` / `FIXME`），迫使 Agent 要么修根因、要么沉淀为确定性测试/门禁。
- **白名单豁免**：`@knowledge` 溯源注释、`@cloze` / `MANUAL` 区域内的 `TODO(intent)` 与挂有 `#<数字>` Issue 编号的追踪条目。
- **核心落地切口**：`tools/check-excuse-comments.mjs`（独立模块可单测 + 支持扫描 JS/MJS 与 Scala 源码）接入 `tools/lint.mjs`；新增 `test/v2-excuse-comment-gate.test.mjs`。
- **完成标准**：`npm run lint` 对当前 `main` 0 违规通过；注入借口注释必红、白名单注释必绿。

---

### 卡片 3（P1 · 第 3 顺位）：`#19` — `truthsrc` 自身深模块与依赖分层门禁
- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/19>
- **目标**：将“深模块（窄接口、深封装）+ 分层依赖检查 + 小步迭代”落地到 `metarch-truthsrc` 自身：
  1. **模块形状度量**：输出所有 `lib/**/*.mjs` 的行数、导出接口宽度（export 数）、深宽比（LOC/export），公布最宽/最浅模块清单。
  2. **确定性依赖分层与零循环门禁**：新增 `tools/check-module-deps.mjs` 并接入 `tools/lint.mjs`，冻结当前实测的干净 DAG（0 循环依赖、`ears`/`layout`/`root`/`workshop` 零逆向依赖、禁止任何低层反向 import `lib/v2/`）。
  3. **小步深模块重构切片**：按模块边界逐个切片瘦身（优先候选：`lib/v2/structure-loader.mjs`、`lib/products/contract-schemas.mjs`、`lib/v2/cli.mjs`），每次切片独立绿灯过 CRAP + JS 变异门禁。
- **完成标准**：`tools/check-module-deps.mjs` 接入 `npm run lint` 且 0 违规通过；构造模拟循环依赖或 `ears → v2` 逆向 import 必红（单测验证）。

---

### 卡片 4（P1 · 第 4 顺位）：`#25` — 显式禁令清单统一门禁
- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/25>
- **目标**：用一份显式禁令清单 + 一个确定性门禁把已拍板的架构红线锁死（不再靠人工 Review 逐次抓）：
  1. **单一 HTTP 适配器**：禁止 Play 之外再造第二/第三路由（复用并统一 `tools/lint.mjs` 现有 `PLAY_RUNTIME_INVARIANTS`）。
  2. **非 `@cloze`/`MANUAL` 区域禁 `???`**：在 `verify-gate.mjs` / Scala 扫描器拦截生成区与非手写占位符中的 `???`。
  3. **Domain 层禁直连数据库**：`domain/` 禁止出现 `java.sql` / `javax.sql` / `slick` / `jdbc` / `mongodb` / `play.api.db` 导入。
  4. **Domain / Application 层 `throw` / `require` 纯净度检查**：提供统一检查器（支持基线/告警与严格阻断模式，与 `#14` WartRemover/Scalafix 对齐）。
- **核心落地切口**：`lib/v2/banned-patterns.mjs`（单一权威禁令清单 + 扫描器，覆盖生成器静态不变量与生成/手写 Scala 源码），接入 `tools/lint.mjs` 与 `lib/v2/verify-gate.mjs`；配套 `test/v2-banned-patterns.test.mjs`。

---

### 卡片 5（P1 · 第 5 顺位）：`#22` — ReadModel 承载设计理由 `rationale`
- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/22>
- **目标**：遵循 CQRS query-first 与 ADR 原则，为 `structures/*.yaml` 的 `readModels[]` 增加 `rationale` 4 字段槽位（`question` / `decision` / `actor` / `sourceEvents`），让每个读模型自带“为什么存在”的因果链。
- **前置决策**：是否强制所有 `readModels` 必填，还是先可选 + 在 `completeness-v2`（Layer 1）中标记缺失 `rationale` 的读模型（推荐后者：零破坏平滑接入）。
- **核心落地切口**：`lib/v2/structure-loader.mjs`（规范化 `rationale`，注意保持 Tier 1 变异基线 ≥ 93.33%）、`lib/v2/completeness.mjs`、`lib/v2/query-cli.mjs`（`where-read` 返回 `rationale`）、`lib/v2/signoff.mjs`。

---

### 卡片 6（P1 · 第 6 顺位）：`#14` — 生成 Scala 五层静态检查规范与生成器清理
- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/14>
- **目标**：敲定生成 Scala 服务的五层静态检查规则（Compiler `-Werror/-Xlint`、WartRemover、Scapegoat + Scalafix + scalafmt、`check-magic-literals.mjs`、复杂度门禁），并清理生成器发出的低级坏味道。
- **前置决策**：
  1. `domain/`、`application/` 严格零 `Any`/`Throw`/`Var`；`interfaces/`、`infrastructure/` 是否允许 Play/JSON 必需的 `Map[String, Any]` 与 DI 构造器？
  2. 参数个数门禁（`params ≤ 3`）是否豁免 `AggregateStateController`、`Entity.State`、多参业务命令？
  3. 业务状态枚举统一发 `sealed trait` / `object`，错误码/HTTP 路径字面量进 `allow.json`？
  4. 实跑 `Play 2.8.18 + Scala 2.13.14 + ScalaPB + Scoverage + Scapegoat + Scalafix`，验证零插件冲突。

---

### 卡片 7（P1 · 第 7 顺位）：`#15` — 静态检查随生成项目交付 + 生成器 CI 重生成对账
- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/15>
- **目标**：把 `#14` 冻结的五层静态检查套件通过 `lib/v2/targets/scala-play/families/project-scaffold.mjs` 打进每个新生成服务，并在 `co_arising_v2_ci.yml` 增加参考服务重生成 + 五层静态检查对账 job。
- **强依赖**：`#14`。

---

### 卡片 8（P1 · 第 8 顺位）：`#20` — 晋升保留故事线（事件序列 + 命令风暴 + Role×Stage 矩阵）
- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/20>
- **目标**：修复“工作坊 inbox 的事件序列与命令风暴在晋升到 `truth/` 时丢失、只剩聚合结构”的断点；建立类型化的故事时序与 Role×Stage×ReadModel 矩阵槽位，打通向 `#21`（Feature-map Demo）与 `#13` 13C（状态×事件穷举）的真源输入。
- **前置决策**：复用/扩展现有 `eventFlow` + `journeys` + `stories` 节点，还是新增顶层 `storyMatrix` 节点？首个晋升验证真源选哪个上下文？

---

### 卡片 9（P1 · 第 9 顺位）：`#21` — Feature-map Demo Skill
- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/21>
- **目标**：建设通用能力（不硬编码具体业务上下文），交付三件套：
  1. **Feature Map**（Role×Stage 文本线框矩阵，每格关联 Story + 命令/事件链 + ReadModel 读回与 `#22` rationale）；
  2. **可执行 Demo 脚本**（直接执行已生成的 Gherkin 场景针对真实 API，强制“每写必读回”，首失败即停报告断点）；
  3. **独立证据验收页**（API 快照 / 状态读回 / 期望 vs 实际，反串通）。
- **依赖**：`#20`（完整故事输入）、`#22`（读回理由）、`#26`（免全树重读查表）。

---

### 卡片 10（P2 · 第 10 顺位）：`#24` — 释后真实用户 Fuzz 环路
- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/24>
- **目标**：将已存在的 `tools/diff-fuzz-v2.mjs`、`tools/stateful-trace-fuzz-v2.mjs`、`tools/e2e-play-smoke.mjs` 接到发布后 Job，并配套一个 Skill：对每个失败场景自动提出带“复现步骤 → 期望读回 → 实际返回”的 Fix Issue，由人工裁决（严禁自动合并）。
- **前置决策**：触发频率（每次 release 还是每日夜间）、目标构建物、Issue 先行 vs PR。

---

### 卡片 11（P2 · 第 11 顺位）：`#18` — 高层反馈环路与不确定性转换器蓝图
- **链接**：<https://github.com/co-arising/metarch-truthsrc/issues/18>
- **目标**：盘点 `PRD → Distill → Truth/EARS → Z3 → Codegen → Handwritten Cloze → Runtime E2E → Post-Release Fuzz` 全链路不确定性转换器总表（纳入 `#13`–`#26` 成果），并完成 Brownfield 蒸馏闭环 / Agent-to-Agent 领域事件互审对照实验。

---

## 5. 新开会话启动提示模板

- `阅读 knowledge_base/architecture/open_issues_roadmap_2026_12.md 的卡片 1（#26），实现 where-read / which-aggregates / which-stories 小查询 CLI 并按六环门禁验证。`
- `阅读 knowledge_base/architecture/open_issues_roadmap_2026_12.md 的卡片 2（#23）与卡片 3（#19），按六环门禁落地借口注释门禁与 lib/ 依赖分层零循环门禁。`
- `阅读 knowledge_base/architecture/open_issues_roadmap_2026_12.md 的卡片 6（#14），先对齐 4 个前置决策再清理生成器并实跑 Scala 2.13 五层静态检查。`
