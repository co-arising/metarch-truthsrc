# `metarch-truthsrc` Open Issues 优先级评估与逐个消灭规划（#13–#26）

> **文档基准**：`metarch-truthsrc` `main` @ `#13C`（2026-12-07）  
> **适用范围**：GitHub 仓库 [co-arising/metarch-truthsrc](https://github.com/co-arising/metarch-truthsrc/issues) `#13`–`#26` 共 14 个 Issue（**已全部收口关闭 14/14**：`#13`、`#14`、`#15`、`#16`、`#17`、`#18`、`#19`、`#20`、`#21`、`#22`、`#23`、`#24`、`#25`、`#26`，**Open Issues = 0**）  
> **使用方式**：本文档用于按序逐个讨论、拍板并消灭所有 Open Issues；每张执行卡片均附有“当前 `main` 实核修正”“前置决策清单”“建议落地切口”与“验收标准”。

---

## 1. 全景视图与 5 条协同演进轨道

14 个 Issue 构成 **5 条协同演进轨道**：

```mermaid
flowchart LR
  subgraph A["轨道 A：编译器自身质量与架构闸门"]
    I17["#17 CRAP 门禁<br/>CLOSED · 0 CCN>20 · 0 CRAP>30"] --> I16["#16 JS 变异门禁<br/>CLOSED · Tier1 90% · 3层自动触发"]
    I16 --> I23["#23 禁止借口注释门禁<br/>CLOSED · tools/lint.mjs 强阻断"]
    I16 --> I19["#19 深模块与依赖分层门禁<br/>CLOSED · 封装/_internal+6阶段DAG+单向形态棘轮+6切片深模块演进"]
    I16 --> I25["#25 显式禁令清单统一门禁<br/>CLOSED · 4规则目录+下游脚手架/CI全接线"]
  end

  subgraph B["轨道 B：需求/真源完备性与低 Token 查表"]
    I13A["#13 完备性三层 L1/L2/L3<br/>CLOSED · 13A+13B+13C State×Event 穷举"] --> I26["#26 真源小查询 CLI<br/>CLOSED · where-read/which-*"]
    I13A --> I22["#22 ReadModel rationale 4字段<br/>CLOSED · loader/completeness/where-read/signoff"]
  end

  subgraph C["轨道 C：生成 Scala 静态质量"]
    I14["#14 五层静态检查规范<br/>CLOSED · WartRemover+Scapegoat3.1.2+Scalafix+L4/L5"] --> I15["#15 随生成项目交付<br/>CLOSED · static-quality-suite+CI重生成对账"]
    I25 -.Scala 侧对齐.-> I14
  end

  subgraph E["轨道 E：故事晋升 → 可执行 Demo → 释后 Fuzz"]
    I20["#20 晋升保留事件序列与命令风暴<br/>CLOSED · readsViews + stage.timeline"] --> I21["#21 Feature-map Demo Skill<br/>CLOSED · feature-map-v2 + ScreenSpec + Acceptance"]
    I22 -.提供为何为空的因果链.-> I21
    I26 -.免全树重读查表.-> I21
    I21 --> I24["#24 释后真实用户 Fuzz 环路<br/>CLOSED · workflow+drafter+skill"]
  end

  subgraph D["轨道 D：高层不确定性转换器元蓝图"]
    I18["#18 高层反馈环路蓝图<br/>CLOSED · 18类不确定性总表 + 双环设计 + 盲审实证(0/8全自动存活)"]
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
| **DONE** | — | P0 | **#17** | `truthsrc` 自身 CRAP 门禁 | **已关闭**（`acdc5459` / `643c33fd`）：321/321 PASS，Line **95.01%**，Branch **75.05%**，**0 `CCN > 20`**，**0 `CRAP > 30`**，ESLint `--max-warnings 0` 锁定。 | — | 已完成 |
| **DONE** | — | P1 | **#16** | `truthsrc` 自身第三道闸门（JS 变异测试） | **已关闭**（`643c33fd`）：零依赖 AST JS 变异门禁，Tier 1 基线冻结 **90.00%（234/260）**，CI PR diff + `run-ring.sh` + `.githooks/pre-push` 三层自动阻断。 | — | 已完成 |
| **DONE** | — | P0 | **#26** | 真源小查询 CLI（`where-read` / `which-aggregates` / `which-stories`） | **已关闭**（`3c0f0d94`）：`lib/v2/query-cli.mjs` + 3 个只读单行/短 JSON 子命令接入 `bin/truthsrc.js`（共 32 个 CLI 命令），已在 `appssv-v2` 与 `bank-wealth-demo` 实测单行秒级返回；`query-cli.mjs` 变异杀死率 82.97%。 | — | 已完成 |
| **DONE** | — | P1 | **#23** | 禁止“借口注释”的确定性 Lint 门禁 | **已关闭**（`b23ea6cc`）：`tools/check-excuse-comments.mjs` 接入 `tools/lint.mjs`（Day-1 Error，全仓 0 违规），拦截中/英文绕过借口与无 Issue 裸 TODO，白名单放行 `@knowledge`/`@cloze`/`TODO(intent)`/`#issue`。 | — | 已完成 |
| **DONE** | — | P1 | **#22** | ReadModel 承载设计理由 `rationale`（query-first ADR 4 字段） | **已关闭**（`6a8ab958`）：`structure-loader.mjs` 规范化并校验可选 `readModels[].rationale`（`question`/`decision`/`actor`/`sourceEvents`），全链路透出至 `completeness-v2`、`where-read`（`{why:...}`）与 `signoff/lineage.md` §4b；diff 变异杀死率 **100%（27/27）**。 | — | 已完成 |
| **DONE** | — | P2 | **#24** | 释后真实用户 Fuzz 环路（自动提修复 Issue、人工裁决） | **已关闭**（`514aebdc`）：新增 `tools/post-release-fuzz-report.mjs`、`.github/workflows/post_release_fuzz.yml`（release / nightly / manual，严禁自动合并）与 `skills/coarising_post_release_fuzz/SKILL.md`（10 个 Skill 全部过契约检查）。 | — | 已完成 |
| **DONE** | — | P0 | **#13** | 完备性三层（L1 只读报告 + L2 盲回译 + L3 State×Event 穷举） | **已关闭**（13A `42f29b9f` + 13B `5ebae856` + 13C）：`completeness-v2` + `back-translate-v2` + `state-matrix-v2`（`lib/v2/state-event-matrix.mjs` + `_internal/render.mjs`，三值 Kleene 守卫偏求值 + `eventFolds` 转移抽取 + BFS 可达性/非终态死胡同审计 + `signoff/state-event-matrix.{json,md}`）；`appssv-v2` 实测 551/551（100%）覆盖并检出 12 个不可达/死胡同缺口，`bank-wealth-demo` 检出 23 个缺口；diff 变异 **89.45%（246/275）**。 | — | 已完成 |
| **DONE** | — | P1 | **#19** | `truthsrc` 自身深模块与依赖分层门禁 | **已关闭**（`b23ea6cc` → `6413e520` → `77b8fb29` → `6e8be1a4` → `371bde90` → `0615db74` → `53909e0b`）：落地 `_internal/` 强封装门禁 + `lib/v2/` 6 阶段子层 DAG + `tools/module-shape-baseline.json` 单向形态棘轮（新模块强制 `≤600` 行 / `≤8` 导出），并完成 6 个小步深模块切片（`contract-schemas.mjs` 3,197→10 行、`atlas-viewer.mjs` 1,477→121 行、`cli.mjs` 885/40→364/8、`verify-gate.mjs` 1,097/17→775/10、`diagrams.mjs` 1,416/12→991/4、`scala-domain.mjs` 1,729/15→1,497/8、`layout-strategy`/`static-quality-suite`/`value-object-package` 全数脱表），豁免模块 `41 → 35`（全仓 134 模块 0 循环、0 分层/封装/阶段/形态违规，347/347 PASS，Branch 76.84%）。 | — | 已完成 |
| **DONE** | — | P1 | **#25** | 显式禁令清单统一门禁（单 HTTP 适配器 / 无 `???` / 域纯净度） | **已关闭**：`lib/v2/banned-patterns.mjs`（4 规则目录，变异 93.33%）+ 生成服务受管脚本 `generated-scaffold/scripts/check-banned-patterns.mjs` 随每个服务与 `.github/workflows/ci.yml` 交付，并在 `check-regen-parity.mjs` 持续门禁。 | — | 已完成 |
| **DONE** | — | P1 | **#14** | 生成 Scala 五层静态检查规范与生成器清理 | **已关闭**：完整五层静态套件实跑验证通过（Play 2.8.18 + Scala 2.13.14 + sbt 1.9.9 + WartRemover 3.2.5 + Scapegoat 1.2.13/3.1.2 + Scalafix 0.13.0 + Scalafmt 2.5.4/3.8.6 + 零依赖 `check-magic-literals.mjs` + `check-scala-complexity.mjs`）；直接修复生成器中 5 处 Scapegoat Error、3 处 `Wart.Var` 与 1 处领域层 `mutable.ListBuffer`（0 错误通过）。 | — | 已完成 |
| **DONE** | — | P1 | **#15** | 静态检查随生成项目交付 + 生成器 CI 重生成对账 | **已关闭**：`lib/v2/targets/scala-play/static-quality-suite.mjs` 随每个 `scala-cqrs-play-service-v2` 发射 8 个受管门禁文件 + 根 `.github/workflows/ci.yml`；新增 `tools/check-regen-parity.mjs` 接入 `co_arising_v2_ci.yml`（Ring 2 确定性零 diff + Ring 4 `--with-sbt` 实跑 WartRemover/Scapegoat），75 受管文件 0 漂移、`e2e-play-smoke.mjs --require-sbt` 全绿。 | — | 已完成 |
| **DONE** | — | P1 | **#20** | 晋升保留故事线：事件序列 + 命令风暴 + Role×Stage 矩阵 | **已关闭**：`lib/v2/story-wiring.mjs`（零破坏扩展 `stories[].readsViews` + `journeys[].stages[].timeline`，新增 `V2_STORY_UNKNOWN_READS_VIEW` / `V2_JOURNEY_STAGE_UNKNOWN_TIMELINE` 校验，变异杀死率 **90.91% 20/22**；`structure-loader.mjs` 0 新增变异点，保持 Tier 1 基线 93.33%）。 | — | 已完成 |
| **DONE** | — | P1 | **#21** | Feature-map Demo Skill（Role×Stage 地图 + 可执行 Demo + 验收页） | **已关闭**：通用引擎 `lib/v2/feature-map.mjs`（Role×Stage 矩阵保留空格诊断、按 `eventFlow` 时序排序、自动化策略边+人工决策 `readsViews` 边、Screen Spec、`demoPlan` 与首失败即停 `buildDemoAcceptanceReportV2`）、CLI `truthsrc feature-map-v2`（33 CLI）、`signoff/feature-map.{json,md}` 与通用技能 `skills/coarising_feature_map_demo/SKILL.md`（11 Skills）；diff 变异 **86.52%（199/230）**，已在 `appssv-v2` 与 `bank-wealth-demo` 双试点验证。 | — | 已完成 |
| **DONE** | — | P2 | **#18** | 高层反馈环路与不确定性转换器蓝图（Brownfield + Agent 互审实证） | **已关闭**：沉淀 [uncertainty_converters_blueprint_2026_12.md](uncertainty_converters_blueprint_2026_12.md)——覆盖全链路 18 类不确定性转换器总表（14 已激活、1 部分、2 显式 `NO LOOP YET`）、Brownfield 蒸馏闭环 + 双轮对抗式领域事件互审转换器形式化设计，以及 `appssv-v2` + `bank-wealth-demo` 真实盲审实验实证（Round 1 80% 缺陷发现重合度，Round 2 0/8 全自动闭环存活，拦截 3 类真实不变量/IDOR/1:N 回归，证实“双轮互审压缩决策面 + 人类终裁”范式）。 | — | 已完成 |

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

### 全部完成归档（14/14 CLOSED，0 Open Issues）：`#13`–`#26`
- **`#17`**（`acdc5459`）：`tools/crap-gate.mjs` + `tools/crap-baseline.json` + ESLint `--max-warnings 0`，当前 **350/350 PASS**（79 文件），Line **94.93%**，Branch **77.11%**，`0 CCN > 20`、`0 CRAP > 30`。
- **`#16`**（`643c33fd`）：`tools/js-mutation-*.mjs` + `tools/js-mutation-baseline.json`，Tier 1 基线 **90.00%（234/260）**，CI + `run-ring.sh` + `.githooks/pre-push` 三层自动执行。
- **`#26`**（`3c0f0d94`）：`lib/v2/query-cli.mjs` + `truthsrc where-read` / `which-aggregates` / `which-stories`（默认单行输出 + `--format json`），已在 `appssv-v2` 与 `bank-wealth-demo` 试点通过，diff 变异杀死率 82.97%。
- **`#23`**（`b23ea6cc`）：`tools/check-excuse-comments.mjs` 接入 `tools/lint.mjs`（Day-1 Error，全仓 0 违规，白名单豁免 `@knowledge`/`@cloze`/`TODO(intent)`/`#issue`）。
- **`#22`**（`6a8ab958` + `e67c11ee`）：`lib/v2/readmodel-rationale.mjs` 规范化并校验可选 `readModels[].rationale` 4 字段，透出至 `completeness-v2`、`where-read`、`signoff/lineage.md` §4b 与 `feature-map-v2`。
- **`#24`**（`514aebdc`）：`tools/post-release-fuzz-report.mjs` + `.github/workflows/post_release_fuzz.yml` + `skills/coarising_post_release_fuzz/SKILL.md`（仅提 Fix Issue 供人工裁决，严禁自动合并）。
- **`#20` + `#21`**（`67a59a70`）：`lib/v2/story-wiring.mjs`（`stories[].readsViews` + `journeys[].stages[].timeline`）+ 通用 `lib/v2/feature-map.mjs` + `truthsrc feature-map-v2` + `signoff/feature-map.{json,md}` + `skills/coarising_feature_map_demo/SKILL.md`；diff 变异 **86.52%（199/230）**，双仓试点通过。
- **`#14` + `#15` + `#25`**（`7e0e285b`）：`lib/v2/targets/scala-play/static-quality-suite.mjs` 随每个生成服务交付完整五层静态检查套件（WartRemover 3.2.5 + Scapegoat 1.2.13/3.1.2 + Scalafix 0.13.0 + Scalafmt 2.5.4/3.8.6 + `check-magic-literals.mjs` + `check-banned-patterns.mjs` + `check-scala-complexity.mjs` + `.github/workflows/ci.yml`）；直接清理生成器 5 处 Scapegoat 错误、3 处 `Wart.Var` 与 1 处领域层 `mutable.ListBuffer`；新增 `tools/check-regen-parity.mjs` 接入 `co_arising_v2_ci.yml`（75 受管文件 0 漂移、`sbt Compile/compile; Test/compile; scapegoat` 0 错误、`e2e-play-smoke.mjs --require-sbt` 全绿、diff 变异 **100% 3/3**）。
- **`#18`**（`e4348f49`）：产出 [uncertainty_converters_blueprint_2026_12.md](uncertainty_converters_blueprint_2026_12.md)，完整交付 18 类不确定性转换器总表、Brownfield 蒸馏闭环与双轮对抗式领域事件互审转换器形式化设计，并在 `appssv-v2` 与 `bank-wealth-demo` 上完成真实双盲互审实验（Round 1 80% 重合度，Round 2 0/8 无人类全自动闭环存活），以实证回答开放问题。
- **`#19`**（`b23ea6cc` + `6413e520` + `77b8fb29` + `6e8be1a4` + `371bde90` + `0615db74` + `53909e0b`）：
  - **Stage 1 + 2A 确定性架构门禁**（`tools/check-module-deps.mjs` + `tools/module-shape-baseline.json`）：接入 `tools/lint.mjs`，同时强制 0 循环依赖、跨层 DAG、`_internal/` 私有封装（`arch/internal-encapsulation`）、`lib/v2/` 6 阶段子层 DAG（`arch/v2-phase-layering`）以及单向形态棘轮（新模块强制 `≤600` 行、`≤8` 导出，历史大文件只许下降不许膨胀）。
  - **Stage 2B–3B 小步深模块切片（每步均过 diff JS 变异门禁 ≥ 80%）**：
    - `verify-gate.mjs`（`1,097 行 / 17 导出 → 775 行 / 10 导出`，抽离 `_internal/{files,classpath,provenance-and-onion}.mjs`，diff 变异 **90.48% 76/84**）；
    - `contract-schemas.mjs`（`3,197 行 → 10 行`，静态 JSON Schema 分离至 `lib/products/schemas/*.json`）+ `static-quality-suite.mjs`（`11 → 3` 导出）+ `layout-strategy.mjs`（`16 → 7` 导出）+ `value-object-package.mjs`（`10 → 8` 导出），四模块同步脱表；
    - `cli.mjs`（`885 行 / 40 导出 → 364 行 / 8 导出`，抽离 `_internal/{flags,query-commands,view-and-audit-commands,build-commands}.mjs`，完全脱表，diff 变异 **91.43% 96/105**）；
    - `atlas-viewer.mjs`（`1,477 行 → 121 行`，静模 HTML 外置至 `atlas-viewer/_internal/atlas-template.html`，完全脱表）+ `diagrams.mjs`（`1,416 行 / 12 导出 → 991 行 / 4 导出`，抽离 `_internal/{helpers,solution-diagrams}.mjs`，diff 变异 **92.50% 111/120**）；
    - `scala-domain.mjs`（`1,729 行 / 15 导出 → 1,497 行 / 8 导出`，抽离 `_internal/{extern-contracts,cloze-sync}.mjs`，diff 变异 **82.00% 123/150**）。
  - **Stage 4 收口度量**：豁免基线 `41 → 35`，全仓 134 个 `lib/*.mjs` 中 133 个模块导出面 `≤ 8`（仅 `verify-gate.mjs` 为 10），`run-ring.sh truthsrc pre-pr` 全绿（347/347 PASS、Line 94.87%、Branch 76.84%、0 `CRAP > 30`、0 `CCN > 20`、Tier 1 5 个核心文件零回归）。
- **`#13`（Phase 13A `42f29b9f` + Phase 13B `5ebae856` + Phase 13C 完成，CLOSED）**：
  - **Phase 13A（Layer 1）**：`lib/v2/completeness.mjs` + `truthsrc completeness-v2` + `signoff/completeness-report.{json,md}`（6 张覆盖矩阵 + Open Debt + 具名缺口清单；试点 `appssv-v2` 23 缺口、`bank-wealth-demo` 17 缺口；diff 变异 87.03%）。
  - **Phase 13B（Layer 2）**：`lib/v2/back-translation.mjs` + `truthsrc back-translate-v2`（Mode A 零泄漏盲回译草稿 + Mode B 中英文逐句差集审计表）+ `signoff/blind-prd-draft.md` + `skills/coarising_distill/references/blind_back_translation.md` & `SKILL.md` Phase 3.2（diff 变异 86.18%）。
  - **Phase 13C（Layer 3）**：`lib/v2/state-event-matrix.mjs` + `_internal/render.mjs` + `truthsrc state-matrix-v2`（34 CLI）+ `signoff/state-event-matrix.{json,md}`——基于 `canonical-v2.json` 已具备的一等 `eventFolds`、枚举/布尔 `stateFields` 与 EARS 规则守卫 AST，以三值 Kleene 偏求值（含 `first-hit` 遮蔽与 `succeed-empty` 幂等放行）构建 `State × Command` 与 `State × Event` 穷举矩阵、BFS 可达性分析与非终态死胡同审计；双仓实测：`appssv-v2` 7 个状态机 551/551（100%）覆盖并精准检出 12 个跨命令不可达/死胡同缺口（含 `RechargeBatchExecution.phase` 3 个不可达态、`SalaryPlan.status[terminated]` 不可达、`UserQuotaRelease.releaseStage` 6/7 不可达），`bank-wealth-demo` 2 个状态机检出 23 个缺口；`run-ring.sh truthsrc pre-pr` 全绿（**350/350 PASS**，Line **94.93%**，Branch **77.11%**，diff 变异 **89.45% 246/275**）。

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
