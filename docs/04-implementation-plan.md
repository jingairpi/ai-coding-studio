# 实施计划（Implementation Plan）

- **上游文档**：[01-prd.md](./01-prd.md)、[02-design.md](./02-design.md)、[03-design-verification.md](./03-design-verification.md)
- **实测状态**：[05-verification-report.md](./05-verification-report.md)

---

## 1. 按依赖排序的交付工作流

每个工作流仅保留必要交付物、前置依赖与验收出口，保持单组织单实例极简架构，不引入未经容量验证的分布式组件。

| 顺序 | 工作流 | 前置依赖 | 核心交付物（涉及模块） | 验收出口 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **领域契约与数据模型** | 无 | `packages/shared`（Zod Schema、可选 `phaseId`、基础维度约束、冻结模型配置、状态机、适用性过滤与归一化计分、行级 Diff 与安全校验）+ `apps/web/prisma/schema.prisma`（含 `evaluationEpoch`、`consentAcceptedAt`、可空 `aiWeightedScore`） | `npm test -w @ais/shared` 全绿；覆盖 AC-08/AC-10 领域规则 |
| **2** | **会话生命周期、冻结与实时一致性** | 1 | `apps/web` 会话 API（对象级归属校验与私人笔记隔离）、`freezeSubmissionAndCreateSnapshot()` 单事务提交冻结、单事务 `appendTimelineEvent`、SSE 初次补齐缓冲、易失在线态与 `BINDING_RESET` 通道、`DECIDED` 全动作 `409` 与原子恢复、`ADMIN` 删除、单实例启动恢复 | `apps/web/test/security-dto.test.ts` 全绿；覆盖 AC-01 至 AC-04 主路径 |
| **3** | **代码沙箱与 AI 编排** | 1 | `packages/sandbox`（生产默认 Docker Fail-Closed、`SANDBOX_REQUIRE_DOCKER=true` 无例外强隔离、超时 `docker rm -f` 强杀容器、退出码 `137` 归类为 `TIMEOUT` 并在 `stderr` 头部注明资源限制、`125/126/127` 归类为 `UNAVAILABLE`、每轮随机 Nonce、Python/TS/Go 零模糊回退精准单测匹配）+ `packages/ai`（AES-256-GCM、流式上下文与独立窗口压缩、诊断脱敏）+ `turn-store.ts` 同步互斥 + 输入输出联合预算钳位与冻结模型参数 | `npm test -w @ais/sandbox`、`npm test -w @ais/ai` 全绿；覆盖 Python/TS 精确与零匹配、Fail-Closed 及诊断脱敏 |
| **4** | **混合评估、人工兜底与决策锁定** | 2、3 | `runEvaluationPipeline()`（严格读取 `SUBMIT` 快照、阶段适用性过滤、零适用隐藏测试不回退、沙箱不可用转 `EVALUATION_FAILED`、单事务 `evaluationEpoch` 写回与重提补触发）+ `verifyEvidenceRefs()`（快照行号核验与禁止仅 `metric:` 计分）+ `decision/route.ts` 单事务原子锁定与 `EVALUATION_FAILED` 人工兜底 | 覆盖 AC-08、AC-10 领域及评估流水线规则 |
| **5** | **前端工作台、离线导出、分析与端到端验证** | 2、3、4 | 三角色 UI（Monaco 内联 Diff、Follow Candidate、品牌定制页、评估失败人工评分表单）、带 CSP 与 `onerror` 徽标降级的离线 HTML 导出器、按用例聚合的隐藏通过率与统一口径分析看板、题库 `hiddenTestPhases` 同步、Playwright 多角色端到端验证 | `npm run build && npm run test:e2e` 全绿；覆盖全旅程主路径 |

---

## 2. 数据库迁移、兼容性与回退策略
- **本地开发（SQLite，当前已验证）**：使用 `npm run db:push` 同步 Schema，配合 `npm run db:seed` 初始化本地开发数据。
- **生产部署（PostgreSQL，上线前必须执行初始化与冒烟）**：当前仓库仅默认配置 SQLite 且未预置 PostgreSQL 迁移目录。正式部署 PostgreSQL 时按以下步骤执行：
  1. 在**开发/预发 PostgreSQL 实例**上将 `apps/web/prisma/schema.prisma` 的 `provider` 设为 `"postgresql"`，运行 `npx prisma migrate dev --name init` 生成版本化基线迁移文件并提交至仓库（严禁对生产数据库运行 `migrate dev`）。
  2. 在**生产 PostgreSQL 实例**先完成数据库备份，再执行 `npx prisma migrate deploy` 应用版本化迁移。
  3. 在目标 PostgreSQL 实例上运行 `npm test` 与关键接口冒烟验证。
- **兼容性与回滚**：后续表结构演进优先采用可空或带默认值的新增列，应用回退时保留兼容列；涉及不可逆变更时按发布前备份恢复并核对会话与报告完整性。

---

## 3. 关键实施风险与处置
| 风险 | 触发信号 | 最小处置方案 |
| :--- | :--- | :--- |
| 生产环境缺少语言 Docker 镜像 | 沙箱返回 `UNAVAILABLE` | 触发 Fail-Closed 拒绝静默降级，预拉取 `python:3.12-alpine`、`node:22-alpine`、`golang:1.23-alpine` 后恢复 |
| 服务进程意外重启 | 存在滞留 `EVALUATING` 会话 | 启动后首次请求自动执行 `recoverInterruptedSessionsOnce()`，转为 `EVALUATION_FAILED` 供重试或人工完成 |
| 上游 LLM 限流或密钥失效 | `AI_ERROR` 频繁出现 | 候选人界面降级为通用提示并退还轮数，面试官在控制台查看脱敏诊断；新建后续面试可改选健康模型（进行中面试保持模型冻结） |
| 历史多阶段题未标注 `phaseId` | 阶段揭示后隐藏测试未按阶段过滤 | 无后续阶段的题目默认全部归属基础题；多阶段题启用前在管理端或 `exercise.json`（`hiddenTestPhases`）核对每条测试/维度的阶段归属 |

---

## 4. 质量门禁与持续补测项

### 4.1 每次合并必过门禁（当前已自动化）
1. `npm run typecheck` — 全工作区 0 类型错误。
2. `npm test` — `@ais/shared`、`@ais/sandbox`、`@ais/ai`、`@ais/web` 全部单元测试通过。
3. `npm run build` — Prisma Client 生成与 Next.js 生产构建通过。
4. `npm run test:e2e` — Playwright 多角色 Computer-Use 端到端闭环通过。

### 4.2 对应 `03-design-verification.md` 中全部 `Partial` 项的专项补测与生产前检查
- **专项集成补测（覆盖 AC-01 – AC-10 的剩余反例）**：
  - AC-01：同名候选人已编辑文件在 `REVEAL_PHASE` 时跳过覆盖测试、非 `ACTIVE` 状态揭示返回 `409` 测试。
  - AC-02 / AC-03：多文件保存失败阻断提交测试、保存/提交并发交错测试、评估中恢复+快速重提 `evaluationEpoch` 隔离集成测试。
  - AC-04：绑定重置断开旧 SSE 并允许新设备重绑测试、跨面试官越权读取/写笔记/导出 `403` 测试。
  - AC-05：流式回复刷新与同页断线 `?replay=1` 续接、上游故障退还轮数与真实模型输入+输出边界集成测试。
  - AC-06 / AC-07：目标 Linux 主机上真实 Docker 守护进程（含 `python:3.12-alpine`、`node:22-alpine`、`golang:1.23-alpine`）单用例精确匹配、超时 `docker rm -f` 强杀容器、三语言内存超限（OOM）冒烟、生产默认 Fail-Closed 与评估期不可用转 `EVALUATION_FAILED` 集成冒烟。
  - AC-08 / AC-09 / AC-10：决策锁定后 `control`/`decision` 返回 `409` 测试、断网浏览器环境离线 HTML 交互与远程 Logo 降级冒烟、未揭示阶段完整评估流水线集成测试。
- **生产上线前环境门禁**：在目标 PostgreSQL 实例完成基线迁移与全链路冒烟，在目标 Linux Docker 主机完成三语言容器冒烟，并实测 20 场并发下的保存、同步与单测延迟是否满足 PRD §7 基线。
