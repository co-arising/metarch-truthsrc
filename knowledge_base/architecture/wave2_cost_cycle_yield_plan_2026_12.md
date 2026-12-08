# Wave 2 优化行动计划：周期 · 成本 · 良率（2026-12）

> **基线快照**：`metarch-truthsrc` `main` @ `e6ac7268`（`#13`–`#26` 14/14 CLOSED，0 Open Issues）  
> **当前实测基线**：`npm run crap` 350/350 PASS（79 文件，Line 94.93%，Branch 77.11%，耗时 ~10m）；增量 JS 变异覆盖索引 ~85–100s + 评估 2–5m；`lib/*.mjs` 136 文件（0 循环，35 历史豁免大文件）；全链路 18 类不确定性转换器中 15 类 ACTIVE。

---

## 一、优化项总表与推荐执行顺序

| 序 | 维度 | ID | 优化项 | 核心切口 | 预期收益 / 验收标准 |
| :---: | :---: | :---: | :--- | :--- | :--- |
| **1** | **周期** | **OPT-T1** | `js-mutation-gate.mjs` 快测优先预算与跨提交增量索引 | [tools/js-mutation-gate.mjs](../../tools/js-mutation-gate.mjs)、[tools/js-mutation-index.mjs](../../tools/js-mutation-index.mjs) | **DONE** — 拆出 `tools/js-mutation-index.mjs`（静态 import 跳数分层 + 跨提交 v2 per-test 增量覆盖缓存）+ 两阶段自适应升级（Phase 1 达标即跳过慢测，不达标自动升级 Phase 2 不削弱门禁）；实测 `state-event-matrix` 273 变异体（`--workers 4`）：索引 **~90s → 1.01s（冷）/ 0s（热）**，总耗时 **5m28s → 80.67s**（跳过 38 个延迟慢测，kill rate 保持 **89.38%**）。 |
| **2** | **周期** | **OPT-T2** | `crap-gate.mjs` 分层快速开发模式（`--unit-only` / `--changed-only`）+ 并行 LPT 调度 | [tools/crap-gate.mjs](../../tools/crap-gate.mjs)、[package.json](../../package.json) | **DONE** — 新增 `--changed-only` / `--diff <ref>` / `--files` / `--unit-only` / `--concurrency` 与 LPT 最长任务优先并行调度；实测单模块 `crap --files` **8.03s**（100% 行覆盖），`crap:unit` **52.3s**（210/210），全量 79 文件 `npm run crap` 从 **~22m → 9m04s（-59%）** 且覆盖率精确一致（Line 95.00% / Branch 77.25%，356/356 PASS）。 |
| **3** | **良率** | **OPT-Y1** | 下游真实仓回灌（`appssv-v2` 优先，`bank-wealth-demo` 跟进） | `appssv-v2` 重生成落盘 `#14/#15` 五层静态套件 + Ring 5 根治 `#13C` 8 处假阳性（`UserQuotaRelease.releaseStage` 7 处 + `TotalQuota.cleared[true]` 1 处）+ 落盘 `state-event-matrix` / `glossary-report` / `review-pack` | **DONE** — `appssv-v2` 重生成落盘 `#14/#15` 五层静态套件（首跑即捕获并纯函数化修复 `ConnectorWireSupport.scala` 8 处 `Wart.Return`/`Wart.Var` 真实违规，672 Scala 源 0 error 编译通过）；Ring 5 升级 `state-event-matrix.mjs` 后假阳性从 12 → 4（仅余 `SalaryPlan.status[terminated]` 及 `RechargeBatchExecution.phase[classified|notifying|notified]` 4 个显式保留兼容枚举，536/536 命令格 100% 覆盖、`--fail-on-unhandled-reachable --fail-on-missing-fold` PASS）；`run-ring.sh appssv pre-pr` 全绿（**5m41s**，JUnit **1,033/1,033 PASS**，HW Scoverage **87.33% stmt / 78.44% branch**，Domain Mut **100% (12/12)**，HW Mut **100% (24/24)**，`audit-coverage-v2` **534/534**，`api-contracts-v2` PASS，`scorecard-v2` 5/5 KPI PASS）。 |
| **4** | **成本** | **OPT-C1** | Skill 首查协议固化（低 Token 查表优先） | `skills/coarising_distill/`、`skills/coarising_cloze_worker/`、`skills/coarising_reverse_distill/`、`skills/coarising_extern_integrate/`、`skills/coarising_feature_map_demo/` | **DONE** — 5 份核心 v2 Skill 固化 Query-First Low-Token 首查红线（强制 `where-read` / `which-aggregates` / `which-stories` / `state-matrix-v2` / `completeness-v2` / `context-pack-v2`，禁止整文件读取 `canonical-v2.json`）；全技能过 `npm run check:contracts`（11 skills PASS）。 |
| **5** | **良率** | **OPT-Y2** | `U02` 统一语言术语表门禁（Glossary / Ubiquitous-Language Drift Gate） | [lib/v2/glossary-gate.mjs](../../lib/v2/glossary-gate.mjs)、[test/v2-glossary-gate.test.mjs](../../test/v2-glossary-gate.test.mjs) | **DONE** — 落地 `truthsrc glossary-v2`（同词异型、枚举词表漂移、拼写/驼峰分裂、显式术语表禁用同义词 + PRD 校验，自动落盘 `signoff/glossary-report.{json,md}`，支持 `--strict` exit 1）；蓝图 `NO LOOP YET` 降至 **0**。 |
| **6** | **良率** | **OPT-Y3** | `U15` Event-Store Upcaster 语义兼容性转换器 | [lib/v2/proto-compat.mjs](../../lib/v2/proto-compat.mjs)、[tools/check-proto-compat.mjs](../../tools/check-proto-compat.mjs)、[test/v2-proto-upcaster-compat.test.mjs](../../test/v2-proto-upcaster-compat.test.mjs) | **DONE** — 扩展 `detectEventEvolutions` + `checkEventUpcasterCompatibility` 与 `--upcasters <file|dir>` / `--require-upcaster-on-additive`；强制持久化事件重命名、删字段、改类型或必选增字段携带历史回放 upcaster 夹具并校验目标 schema；蓝图 `U15` 升级为 **ACTIVE**。 |
| **7** | **成本** | **OPT-C2** | `#19` 深模块棘轮第二波（高变更热点拆解） | 16 个宿主模块拆出私域 `_internal/`：`diagrams`、`event-matrix`、`back-translation`、`system-lineage`、`feature-map`、`block-c-persistence`、`onion-scala`、`mutation-gate`、`locate-v2`、`effect-tck`、`connector-protocol-tck`、`view-v2`、`verify-gate`、`compiler`、`codegen/scala`、`init-v2` | **DONE** — 沿用“零重排宿主 + `_internal/` 封装”范式，`tools/module-shape-baseline.json` 历史豁免大文件从 **35 → 19**（达成 `≤20` 目标），且 `lib/` 全仓 **155 文件 0 个超 8 导出**（`verify-gate.mjs` 10 → 5 直接导出）、0 循环、0 层级/封装/阶段/形态违规，`crap:unit` 202/202 PASS（25s）、0 函数 > CCN 20。 |
| **8** | **成本** | **OPT-C3** | `#18` 双轮对抗领域事件互审（`U07`）+ Brownfield 蒸馏闭环（`U03`）产品化 | [lib/v2/review-pack.mjs](../../lib/v2/review-pack.mjs)、[test/v2-review-pack.test.mjs](../../test/v2-review-pack.test.mjs) | **DONE** — 落地 `truthsrc review-pack-v2`（确定性预筛 5 类架构异味并输出预辩论 ADR 裁决卡 + Round 1/2 盲审提示词包 + `--legacy-manifest` 遗留端点/表对齐闭环）；蓝图 **18/18 全部 ACTIVE**。 |
| **9** | **良率** | **OPT-Y4** | `state-matrix-v2` 可选严格门禁开关 | [lib/v2/state-event-matrix.mjs](../../lib/v2/state-event-matrix.mjs)、[lib/v2/cli/_internal/query-commands.mjs](../../lib/v2/cli/_internal/query-commands.mjs) | **DONE** — 保持默认只读 exit 0，新增 `--fail-on-unhandled-reachable` 与 `--fail-on-missing-fold` 及 `evaluateStateMatrixGateV2`（违规时 exit 1 并输出样本目标）；增量变异与单测全绿。 |

---

## 二、执行约束（压缩上下文后直接沿用）

1. **严格遵循六级反馈环（`GEMINI.md`）**：每个小切片均需过 `npm run lint`（ESLint `--max-warnings 0` + `check-module-deps.mjs`）、`npm run crap:complexity`、增量 JS 变异 ≥80%，推送前跑通 `run-ring.sh truthsrc pre-pr`。
2. **绝不触碰历史未改行**：对大文件做抽离时只做精准删除 + import/re-export，避免无关行进入 diff 变异导致耗时飙升。
3. **每完成一项同步更新本表状态与真实实测数据**，禁止凭推断宣称通过。
