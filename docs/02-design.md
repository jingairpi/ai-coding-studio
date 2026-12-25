# AI Interview Studio — 系统与架构设计文档

- **上游需求**：[01-prd.md](./01-prd.md)
- **设计原则**：遵循第一性原理与最小必要复杂度；默认面向单组织单应用实例高可靠运行，不引入未经容量触发验证的分布式中间件，同时保持清晰的横向扩展演进路径。

---

# 一、顶层架构设计（Top-Level Architecture Design）

## 1.1 设计目标与架构约束
1. **严格隔离边界**：候选人浏览器、非可信代码执行环境、外部模型服务均处于不同信任域；隐藏测试、未揭示阶段、评分标准与模型密钥不得跨越边界泄露。
2. **默认简洁与可移植**：单 Next.js 应用进程承载页面、API、实时推送与轻量异步评估；数据层通过 Prisma 通用标量类型建模，当前在 SQLite（WAL 模式）上完成全量自动化验证，模型结构设计兼容 PostgreSQL（正式切换 PostgreSQL 前须在目标库执行迁移与冒烟验证）。
3. **故障域透明**：进程内流式重放缓存与事件总线保障**存活进程内的页面刷新与短暂断线**无缝恢复；服务进程重启后，所有已落库状态、代码、完整消息与事件通过数据库自动恢复，在途流式响应明确降级为可重试状态。
4. **演进触发条件**：当单实例达到实测容量上限或需要多实例无中断滚动发布时，再评估引入共享事件总线与独立异步任务队列。

## 1.2 系统上下文与信任边界
```mermaid
flowchart TB
  subgraph UntrustedClients["信任边界 A：用户浏览器"]
    C["候选人工作区\n(Monaco + 内联 Diff + 流式 AI + 单测)"]
    I["面试官控制台\n(实时同步 + 跟随模式 + 阶段揭示 + 评估决策)"]
    A["管理员工作台\n(题库 + 模型 + 品牌 + 分析)"]
  end

  subgraph TrustedApp["信任边界 B：受信任应用服务 (Next.js App Router)"]
    Auth["认证、邀请绑定与对象级授权"]
    Session["面试生命周期、工作区与阶段揭示"]
    Realtime["双通道实时推送\n(持久化业务事件 SSE / 易失在线态 / AI 流重放)"]
    AiOrch["AI 编排、双轨预算与脱敏诊断"]
    EvalExport["混合评估流水线、离线报告与分析"]
  end

  subgraph Persistence["信任边界 C：受信任持久化层"]
    DB[("关系数据库\n(Prisma: SQLite WAL / PostgreSQL)")]
  end

  subgraph UntrustedCompute["信任边界 D：受限非可信代码执行"]
    Sandbox["沙箱运行器\n(生产强制 Docker 隔离 / 开发可选本地降级)"]
  end

  subgraph ExternalServices["信任边界 E：外部/私有模型服务"]
    LLM["编码模型 / 评估模型\n(OpenAI / Anthropic / Gemini / OpenAI-Compatible / Mock)"]
  end

  C --> Auth
  I --> Auth
  A --> Auth
  Auth --> Session
  Auth --> Realtime
  Auth --> AiOrch
  Auth --> EvalExport

  Session --> DB
  Realtime --> DB
  AiOrch --> DB
  EvalExport --> DB

  Session --> Sandbox
  EvalExport --> Sandbox
  AiOrch --> LLM
  EvalExport --> LLM
```

## 1.3 逻辑组件与数据所有权
| 组件 | 核心职责 | 独占写权限的数据 |
| :--- | :--- | :--- |
| **认证与授权** | 工作人员登录鉴权、候选人一次性邀请兑换与浏览器 Cookie 绑定校验、会话对象级归属校验 | `User`（读取）、`InterviewSession.candidateBindingHash` |
| **面试与工作区** | 创建并冻结快照、状态机流转、计时校验、工作区自动保存、隐藏阶段揭示与快照生成 | `Problem`、`InterviewSession`（状态/时间/阶段）、`WorkspaceFile`、`WorkspaceSnapshot` |
| **实时同步中心** | 单事务追加业务事件并广播、易失在线状态分发、AI 进行中回合内存缓冲与断线续接 | `TimelineEvent`、`InterviewSession.lastSeq` |
| **AI 编排器** | 构造结构化无泄露上下文、执行并发回合互斥与额度预留/结算、自动历史压缩、上游错误脱敏分流 | `ModelProfile`、`AiMessage`、`InterviewSession`（AI 用量） |
| **沙箱执行器** | 路径安全校验、隔离环境调度、随机结果标记校验、多语言单用例精准过滤与结果归一化 | `ExecutionRun` |
| **评估、导出与分析** | 冻结提交评估、隐藏测试执行、确定性指标计算、防注入模型评价与证据核验、人工覆盖锁定、报告导出与统计聚合 | `EvaluationReport`、`InterviewerNote`、`BrandConfig` |

## 1.4 核心数据流时序

### 1.4.1 提交、异步评估与恢复代际隔离（`evaluationEpoch`）
```mermaid
sequenceDiagram
  participant U as 候选人 / 面试官
  participant API as Session API
  participant DB as 数据库
  participant Eval as 异步评估任务
  participant SB as 沙箱执行器
  participant LLM as 评估模型

  U->>API: 提交 / 提前结束 / 到期触发
  API->>DB: 原子条件更新 ACTIVE -> SUBMITTED/TIMED_OUT，生成 SUBMIT 快照
  API-->>U: 立即返回提交确认（不阻塞等待评估）

  API->>Eval: 触发异步评估（携带当前 evaluationEpoch）
  Eval->>DB: 原子抢占 status -> EVALUATING，读取冻结文件/快照/Rubric
  Eval->>SB: 执行公开测试 + 隐藏测试（Fail-Closed 隔离）
  SB-->>Eval: 返回标准化结果
  Eval->>LLM: 提交脱敏指标 + XML 隔离不可信代码/对话 + 冻结 Rubric
  LLM-->>Eval: 返回结构化 JSON 评分与追问建议
  Eval->>Eval: Schema 校验 + 证据真实存在性核验 + 确定性加权计分

  alt 会话期间被面试官恢复（evaluationEpoch 已递增）
    Eval->>DB: 条件更新 where(status=EVALUATING, evaluationEpoch=epoch) -> count=0
    Note over Eval,DB: 静默丢弃过期评估结果，绝不覆盖新一轮作答
  else 会话仍处于当前代际
    Eval->>DB: 事务写入 EvaluationReport 并更新 status -> REVIEWED
  end
```

### 1.4.2 AI 流式对话与刷新续接
```mermaid
sequenceDiagram
  participant C as 候选人浏览器
  participant Chat as Chat Route
  participant Store as ActiveTurnStore
  participant DB as 数据库
  participant LLM as 编码模型

  C->>Chat: POST /api/candidate/chat (Accept: text/event-stream)
  Chat->>Store: 检查该 sessionId 是否已有进行中回合（有则 409 拒绝）
  Chat->>DB: 原子预留 1 turn 并校验 turns/tokens 上限，写入 USER 消息
  Chat->>Store: 注册 turnId 与内存缓冲
  Chat->>LLM: 发起流式生成（仅含可见上下文）
  loop 增量片段
    LLM-->>Chat: delta chunk
    Chat->>Store: 追加缓冲并广播
    Chat-->>C: SSE event: delta
  end
  Note over C,Store: 若中途刷新页面，重连 GET /api/candidate/chat?replay=1 回放已累计内容并无缝续播
  LLM-->>Chat: 完成并返还精确 token 用量
  Chat->>DB: 累加 aiTokensUsed/成本，写入 ASSISTANT 消息与时间线事件
  Chat->>Store: 标记完成（保留 30s 供即时重连后清理）
  Chat-->>C: SSE event: done
```

### 1.4.3 隐藏阶段揭示与非覆盖同步
```mermaid
sequenceDiagram
  participant I as 面试官控制台
  participant Ctrl as Control Route
  participant DB as 数据库
  participant Bus as Realtime Hub
  participant C as 候选人工作区

  I->>Ctrl: POST REVEAL_PHASE (phaseId)
  Ctrl->>DB: 校验阶段存在且未揭示；仅写入不存在文件或只读说明文件（绝不覆盖候选人已有编辑）
  Ctrl->>DB: 更新 revealedPhaseIdsJson、生成快照、单事务追加 PHASE_REVEALED(ALL)
  Ctrl->>Bus: 广播 PHASE_REVEALED
  Bus-->>C: 候选人 SSE 收到通知，拉取更新后的工作区文件树与提示
```

## 1.5 关键技术决策与取舍
| 决策项 | 选定方案 | 放弃方案 | 取舍依据 |
| :--- | :--- | :--- | :--- |
| **实时同步传输** | 单事务 DB 持久化事件 + 进程内 EventEmitter + 初次补齐缓冲 + 1.5s DB 游标兜底 | 引入独立消息队列 | 单实例下零额外运维依赖，DB 游标与初次缓冲保证断线补齐不漏序 |
| **在线状态同步** | 心跳更新 `candidateLastSeenAt/candidateActiveFile` + 易失内存事件推送 | 每次心跳写入 `TimelineEvent` | 避免高频心跳膨胀审计时间线，同时保持 Follow Candidate 实时响应 |
| **代码执行隔离** | 生产环境强制 Docker（Fail-Closed）；本地开发显式允许 Local Fallback | 生产静默降级为宿主机进程 | 防止真实面试或隐藏测试在宿主机无隔离执行造成越权与泄露 |
| **单测结果防伪造** | 每次执行注入随机 16 位 Hex 结果标记 Nonce + 严格退出码与数量校验 | 固定字符串标记 `__AIS_RESULT__:` | 低成本阻止硬编码标记伪造；同沙箱主动篡改明确列为残余风险并由代码审阅补偿 |
| **离线报告安全** | 服务端全量 `escapeHtml()` + 内联严格 CSP + 上传标志 Data URI / 远程标志 `onerror` 徽标降级 | 依赖 CDN 脚本/远程样式 | 兼顾员工端防 XSS、零 SSRF 风险与完全断网可用 |

---

# 二、详细设计（Detailed Design）

## 2.1 Monorepo 代码组织与依赖方向
依赖严格单向无环：`apps/web -> packages/{ai, sandbox, shared}`，`packages/{ai, sandbox} -> packages/shared`。

| 包路径 | 核心模块与职责 |
| :--- | :--- |
| `packages/shared` | Zod 契约与类型（含可选 `phaseId` 阶段归属）、状态机转换与计时计算、阶段适用性过滤与确定性加权 Rubric 计分、路径/单测过滤/品牌校验、行级 Hunk Diff 与局部回滚（`line-diff.ts`） |
| `packages/ai` | AES-256-GCM 密钥加解密、Vercel AI SDK 多 Provider 工厂、流式编码助手（多文件上下文/Plan Mode/上下文窗口自动压缩/诊断密钥脱敏）、防注入 Rubric 评估器与快照行号级证据核验 |
| `packages/sandbox` | Docker 与 Local Fallback 调度器、Fail-Closed 隔离门禁、每轮随机 Nonce 运行器脚本（Python / Node / Go）、精准单测过滤与结构化结果解析 |
| `apps/web` | Prisma Schema 与种子数据、RBAC 与 Cookie 绑定守卫、单事务事件总线、流式回合存储、REST/SSE Route Handlers、三角色前端工作台、JSON/MD/HTML 导出器与题库同步脚本 |

## 2.2 数据模型、约束、索引与双库可移植性

### 2.2.1 核心实体与关键新增字段
- **`BrandConfig`**（单例 `id = "default"`）：`appName`、`tagline`、`logoUrl`、`primaryColor`、`accentColor`、`surfaceColor`、`ideSurfaceColor`、`updatedAt`。
- **`User`**：`id`、`email`（唯一）、`name`、`role`（`ADMIN` | `INTERVIEWER`）、`passwordHash`（`scrypt`）。
- **`ModelProfile`**：`id`、`name`（唯一）、`provider`、`modelId`、`roleScope`（`CODING` | `EVALUATOR` | `BOTH`）、`baseUrl`、`apiKeyEnvVar`、`encryptedApiKey`（AES-256-GCM）、`maskedKeyHint`、`temperature`、`maxOutputTokens`、`inputCostPer1k`、`outputCostPer1k`、`enabled`。
- **`Problem`**：`id`、`slug`（唯一）、`title`、`descriptionMd`、`assistantContext`、`language`、`difficulty`、`defaultDurationMin`、`version`、`starterFilesJson`、`visibleTestsJson`、`hiddenTestsJson`（每项支持可选 `phaseId`）、`hiddenPhasesJson`、`rubricJson`（每维度支持可选 `phaseId`）、`defaultCodingModelId`、`defaultSystemPrompt`、`defaultMaxAiTurns`、`defaultMaxAiTokens`。
- **`InterviewSession`**：
  - 身份与同意：`inviteTokenHash`（唯一）、`inviteTokenEncrypted`、`candidateName`、`candidateEmail`、`candidateBindingHash`、`consentAcceptedAt`（记录候场知情同意时间）。
  - 归属与生命周期：`interviewerId`、`codingModelId`、`evaluatorModelId`、`status`、`evaluationEpoch`（整型默认 0，每次评估抢占或面试恢复均原子递增以隔离过期任务）、`endedByInterviewer`、`durationSec`、`extraTimeSec`、`startedAt`、`expiresAt`、`submittedAt`、`completedAt`。
  - 冻结快照：`problemVersion`、`problemSnapshotJson`、`rubricSnapshotJson`、`aiPolicySnapshotJson`（包含冻结的 `codingModel` 与 `evaluatorModel` 标识、模型参数及单价；密钥仅通过 `ModelProfile` 引用，不复制到快照）。
  - 协作与排序：`revealedPhaseIdsJson`、`followUpPromptsJson`、`candidateActiveFile`、`candidateLastSeenAt`、`pendingAiReviewNote`、`lastSeq`。
  - 用量统计：`aiTurnsUsed`、`aiTokensUsed`、`estimatedCodingCostUsd`。
- **关联产物实体**（均随 `InterviewSession` 级联删除）：
  - `WorkspaceFile`：`UNIQUE(sessionId, path)`
  - `WorkspaceSnapshot`：`INDEX(sessionId, seq)`，记录 `trigger`（`INIT` | `PERIODIC` | `RUN` | `AI_APPLY` | `SUBMIT`）与冻结文件集合
  - `AiMessage`：`INDEX(sessionId, seq)`，记录 `planMode`、`appliedCount`、`hunksKept`、`hunksUndone`、`inputTokens`、`outputTokens`、`estimatedCostUsd`
  - `ExecutionRun`：`INDEX(sessionId, seq)`，记录 `evaluationEpoch`、`kind`（`VISIBLE` | `HIDDEN_EVAL`）、`sandboxMode`、`status`、`passedCount`、`totalCount`、`testCasesJson`
  - `TimelineEvent`：`UNIQUE(sessionId, seq)`，`INDEX(sessionId, seq)`
  - `InterviewerNote`：`INDEX(sessionId, createdAt)`，关联 `authorId`
  - `EvaluationReport`：`UNIQUE(sessionId)`，记录 `evaluationEpoch`、`status`、`deterministicMetricsJson`、`aiDimensionScoresJson`（每维度含 `insufficientEvidence?`）、`aiWeightedScore`（可空，存在证据不足维度或失败时为 `null`）、`openQuestionsJson`、`evaluatorInputTokens`、`evaluatorOutputTokens`、`evaluatorCostUsd`、`interviewerOverridesJson`、`finalWeightedScore`、`humanAiDelta`、`decision`、`decisionRationale`、`decidedById`、`decidedAt`

### 2.2.2 双数据库可移植性策略
- 所有列均采用 SQLite 与 PostgreSQL 通用标量类型（`String`/`Int`/`Float`/`Boolean`/`DateTime`），复杂嵌套结构通过 JSON 字符串存储并由 `packages/shared` 的 Zod Schema 在读写边界强制校验。
- SQLite 运行时显式开启 `PRAGMA journal_mode = WAL` 与 `PRAGMA busy_timeout = 5000` 以支持并发读写；PostgreSQL 使用原生 MVCC 事务隔离。
- 当前仓库在本地 SQLite 上通过全部自动化单测与 E2E；PostgreSQL 目标环境切换前须切换 `provider = "postgresql"`、初始化迁移并在目标 PostgreSQL 实例上运行冒烟验证。

## 2.3 认证、邀请绑定与对象级授权
1. **工作人员鉴权**：HttpOnly + SameSite=Lax 签名会话 Cookie；密码采用随机盐 `scrypt` 哈希。
2. **对象级会话权限与隐私边界**：
   - `ADMIN` 可访问、控制、导出及按数据保留政策删除组织内所有面试（`DELETE /api/sessions/[id]` 仅限 `ADMIN`，独立于业务决策锁定）。
   - `INTERVIEWER` 仅可访问、订阅、导出、撰写笔记、控制与决策本人负责的面试（`GET /api/sessions` 按 `interviewerId` 过滤；详情/`stream`/`export`/`notes`/`control`/`decision` 校验 `session.interviewerId === staff.userId`，越权一律返回 `403`）；详情与导出中的 `InterviewerNote` 按作者过滤，非管理员仅见本人笔记。
3. **候选人邀请与绑定重置**：
   - 邀请链接仅携带原始随机 Token，服务端仅存 `sha256(token)` 用于查询，并存加密副本供面试官复制。
   - 首次加入（或在重置绑定后于 `LOBBY` / `ACTIVE` 状态重新加入）时生成随机 `nonce` 写入 HttpOnly Cookie，服务端落库 `candidateBindingHash = sha256(nonce)`；后续所有候选人 API/SSE 请求强制比对。
   - 面试官执行 `RESET_CANDIDATE_BINDING` 时清空 `candidateBindingHash`，写入 `INTERVIEWER_ONLY` 审计事件并通过易失内存通道推送 `BINDING_RESET` 立即关闭旧设备活跃 SSE 连接（避免新设备回放历史事件自断连）。
4. **凭据与诊断脱敏**：模型 API Key 采用服务端主密钥派生的 AES-256-GCM 加密落库，API 响应仅返还 `hasApiKey` 与 `maskedKeyHint`；编码 AI 故障（`AI_ERROR`）与评估模型故障（`EVALUATION_FAILED`）的异常诊断在落库前均通过 `redactDiagnosticSecrets()` 清除 `sk-...`、`Bearer ...`、`api_key=...` 等敏感模式。

## 2.4 状态机与并发竞争控制
| 当前状态 | 触发动作 | 执行者 | 守卫条件 | 目标状态 | 原子副作用 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `SCHEDULED` | 兑换有效邀请 | 候选人 | 邀请有效且未绑定/绑定匹配 | `LOBBY` | 写入 `candidateBindingHash`（`INIT` 快照在创建会话时已生成） |
| `LOBBY` | 确认同意并开始 | 候选人 | 已勾选知情同意 | `ACTIVE` | 写入 `consentAcceptedAt`、`startedAt`、`expiresAt` |
| `ACTIVE` | 候选人提交 | 候选人 | `status === ACTIVE` | `SUBMITTED` | 单事务原子更新状态并生成 `SUBMIT` 快照，触发异步评估 |
| `ACTIVE` | 面试官提前结束 | 面试官/管理员 | `status === ACTIVE` | `SUBMITTED` | 同上，记录 `endedByInterviewer = true`，广播 `INTERVIEW_ENDED` |
| `ACTIVE` | 倒计时到期 | 服务端 | `now >= expiresAt` | `TIMED_OUT` | 同上，广播 `STATUS_CHANGED` |
| `SUBMITTED` / `TIMED_OUT` / `EVALUATION_FAILED` / `REVIEWED` | 抢占评估（含重试） | 系统 | 匹配允许源状态 | `EVALUATING` | 单事务切换状态并 **`evaluationEpoch + 1`**，隔离历史在途任务；旧任务结束时若发现会话已重新提交则自动补触发 |
| `EVALUATING` | 评估成功 | 系统 | `status === EVALUATING && evaluationEpoch === epoch` | `REVIEWED` | 单事务条件更新状态并落库 `EvaluationReport`，设置 `completedAt` |
| `EVALUATING` | 评估失败 / 沙箱不可用 | 系统 | `status === EVALUATING && evaluationEpoch === epoch` | `EVALUATION_FAILED` | 单事务更新状态并记录失败原因，允许重试或人工补齐评分 |
| `SUBMITTED` / `TIMED_OUT` / `EVALUATING` / `EVALUATION_FAILED` / `REVIEWED` | 恢复面试 | 面试官/管理员 | 原子条件匹配上述 5 种源状态 | `ACTIVE` | **`evaluationEpoch + 1`** 并清理未决策的旧评估报告；若已超时则保证最低剩余 5 分钟；广播 `INTERVIEW_RESUMED` |
| `REVIEWED` / `EVALUATION_FAILED` | 锁定最终决策 | 负责面试官/管理员 | 所有适用维度均具备有效 AI 分或人工覆盖分 | `DECIDED` | 单事务原子锁定 `DECIDED` 并写入人工覆盖、最终总分、`humanAiDelta`（纯人工或无完整自动分时为 `null`）与决策理由 |
| `DECIDED` | 任何控制/决策变更 | 任意 | — | 拒绝 (`409`) | 所有控制动作与决策接口一律拒绝（管理员政策性删除除外） |

- **单实例进程重启恢复（`recoverInterruptedSessionsOnce()`）**：服务进程启动后首次处理会话请求时自动扫描一次：将已过期 `ACTIVE` 转为 `TIMED_OUT`；将因重启遗留的 `EVALUATING` 转为 `EVALUATION_FAILED`（支持重试或人工完成）；重新触发遗留的 `SUBMITTED` / `TIMED_OUT` 评估任务。
- **保存与提交并发边界**：`PUT /api/candidate/files` 在单个 `prisma.$transaction()` 内原子校验 `status === ACTIVE && (!expiresAt || now < expiresAt)` 后写入 `WorkspaceFile`，防止在途保存越过冻结边界。

## 2.5 API 契约与统一错误模型
| 域 | 关键端点 | 角色权限 | 幂等与冲突控制 |
| :--- | :--- | :--- | :--- |
| **品牌与认证** | `GET /api/branding`、`PUT /api/admin/branding`、`POST /api/auth/login`、`POST /api/auth/logout` | 公开 / Admin / 公开 | 严格 Zod 校验，颜色/Logo 非法返回 `400` |
| **题库与模型** | `GET/POST /api/admin/problems`、`GET/POST /api/admin/models`、`GET /api/admin/analytics` | Admin（列表读取含 Interviewer） | 唯一 slug/name 冲突返回 `409` |
| **会话管理** | `GET/POST /api/sessions`、`GET /api/sessions/[id]`、`DELETE /api/sessions/[id]`、`POST /api/sessions/[id]/control`、`POST /api/sessions/[id]/notes`、`POST /api/sessions/[id]/decision`、`GET /api/sessions/[id]/export`、`GET /api/sessions/[id]/stream` | `DELETE` 仅限 Admin；控制与决策限 Admin / 负责 Interviewer | 状态不合法或终态锁定返回 `409`；对象越权返回 `403` |
| **候选人工作区** | `POST /api/candidate/join`、`GET /api/candidate/session`、`POST /api/candidate/start`、`PUT /api/candidate/files`、`POST /api/candidate/run`、`GET/POST /api/candidate/chat`、`POST /api/candidate/events`、`POST /api/candidate/presence`、`POST /api/candidate/submit`、`GET /api/candidate/stream` | 已绑定 Candidate | 非 `ACTIVE` 写操作返回 `409`；并发 AI 回合返回 `409`；预算耗尽返回 `429`；绑定失效返回 `403` |

- **统一错误响应**：`{ error: string, code?: string }`，状态码语义：`400` 校验失败、`401` 未认证、`403` 越权或绑定失效、`404` 资源不存在、`409` 状态/并发冲突、`429` AI 额度耗尽、`502` 上游模型不可用。

## 2.6 实时同步双协议设计
1. **持久化业务事件流（Interviewer `/api/sessions/[id]/stream` 与 Candidate `/api/candidate/stream`）**：
   - `appendTimelineEvent()` 在**单个 `prisma.$transaction()` 事务内**同时执行 `interviewSession.update({ lastSeq: increment(1) })` 与 `timelineEvent.create({ seq })`，消除并发提交倒序导致 `seq > lastSentSeq` 永久漏事件的风险。
   - 订阅先于首次数据库补齐执行，且在首次 `catchUp()` 完成前将实时事件暂存至 `pendingLive` 队列，补齐结束后按 `seq` 升序刷新并去重，防止实时高序号事件抢先推进游标导致漏发数据库历史行；随后以 1.5s–2s 定时数据库查询兜底。
   - 候选人流严格白名单过滤 `visibility === "ALL"` 持久化事件（`TIME_EXTENDED`、`FOLLOWUP_SENT`、`PHASE_REVEALED`、`INTERVIEW_ENDED`、`INTERVIEW_RESUMED`、`STATUS_CHANGED`）；绑定重置断连信号仅经易失通道投递并立即关闭旧连接。
2. **易失在线态通道（`POST /api/candidate/presence` 与 `GET /api/sessions/[id]/stream`）**：
   - 心跳更新数据库 `candidateLastSeenAt` / `candidateActiveFile` 并顺带触发到期检查；文件切换或离线重连时通过进程内 `emitEphemeralSessionEvent()` 实时推送 `event: presence`。面试官 SSE 的 1.5s 定时器同步监测 `candidateLastSeenAt` 与 25 秒在线阈值，在候选人离线翻转时主动推送 `presence`，且全链路不写入 `TimelineEvent` 表。
3. **AI 文本增量流（`POST /api/candidate/chat` & `GET /api/candidate/chat?replay=1`）**：
   - 在首个异步数据库调用之前通过同步互斥锁 `tryAcquireInFlightSlot(sessionId)` 占用在途槽位（冲突立即返回 `409`，并在 `finally` 释放），消除并发竞态。
   - 若候选人中途刷新，客户端拉取 `?replay=1` 接收累计内容并继续订阅实时 `delta` 至 `done`/`error`；回合结束后在内存保留 30 秒供瞬时重连后释放。

## 2.7 AI 编排、双轨预算与上下文治理
- **上下文白名单构造**：`buildCodingPrompt()` 入参类型在编译期与运行期均不包含 `hiddenTests`、未揭示 `hiddenPhases` 与 `rubric`，仅组装公开题目、`assistantContext`、当前可见文件树、活动文件、选区及最近公开测试输出（显式开启或用户提问命中报错关键词时附加）。
- **双轨容量分离**：
  - **单轮上下文压缩窗口**：使用独立于会话累计额度的单轮上下文窗口上限（默认 `16_000` tokens），当历史消息估算 Token 超过其 70% 时将早期对话摘要压缩并保留最近 4 条原样消息。
  - **会话累计硬预算**：调用前采用冻结的 `codingModel` 参数，估算本次请求输入 Token（`estimatedInputTokens`），计算 `remainingAfterInput = maxTokens - aiTokensUsed - estimatedInputTokens`；不足 64 直接退还轮数并返回 `429`，否则将本次模型 `maxOutputTokens` 钳位至 `min(frozenModel.maxOutputTokens, remainingAfterInput)`，联合约束输入+输出避免单轮越界；完成后结算真实用量与成本，上游报错时退还 `aiTurnsUsed - 1` 并写入脱敏后的 `INTERVIEWER_ONLY` `AI_ERROR` 事件。

## 2.8 工作区编辑、逐段差异审查与阶段文件合并
- **多文件自动保存与提交屏障**：前端按文件路径维护独立防抖计时器与待保存队列；运行测试、发送 AI 请求或提交前并发刷盘所有脏文件，若提交前存在任意文件保存失败则阻断提交并提示重试。应用 AI 代码通过 Monaco `editor.executeEdits("ai-apply", ...)` 保留原生 `Ctrl/Cmd+Z` 栈。
- **逐段审查**：`computeLineDiffHunks(before, after)` 生成连续变更块，内联渲染新增行与删除视图区及逐块 `Keep` / `Undo` 按钮；每次操作上报 `AI_HUNK_REVIEWED` 更新 `AiMessage.hunksKept/hunksUndone`，撤销时追加简短静默审阅提示至 `pendingAiReviewNote` 供下一轮 AI 请求消费并清空。
- **隐藏阶段文件合并（仅限 `ACTIVE`）**：`REVEAL_PHASE` 在单个数据库事务内校验 `status === "ACTIVE"` 且尚未揭示（非 `ACTIVE` 返回 `409`，防止提交后改变评分适用范围），创建不存在的文件或仅更新原本已为只读（`existing.readOnly === true`）的说明文件、记录 `revealedPhaseIdsJson`；凡候选人可编辑文件（`!existing.readOnly`）一律保留不覆盖，并在 `PHASE_REVEALED` 事件中携带 `skippedFiles` 清单。

## 2.9 代码执行沙箱与抗篡改多语言适配器
1. **隔离策略、容器超时终止与 Fail-Closed 门禁**：
   - Docker 模式强制附加 `--rm --name ais-run-<runNonce> --user <uid>:<gid> --network=none --memory=256m --memory-swap=256m --cpus=0.5 --pids-limit=64 --cap-drop=ALL --security-opt=no-new-privileges`，注入 `HOME/GOCACHE/GOPATH=/work` 并挂载独立临时目录；超时除终止客户端进程外，异步执行 `docker rm -f ais-run-<runNonce>` 强杀运行中容器；容器因内存/资源超限返回退出码 `137` 归类为 `TIMEOUT` 并在 `stderr` 头部注明资源限制（Go/TypeScript 测试子进程被单独强杀时，父进程退出码可能不是 `137`，此时结果可能为 `FAILED` 或 `ERROR`，属已知限制）；若 `docker run` 自身返回退出码 `125 / 126 / 127`（容器引擎/启动基础设施故障），统一归类为 `UNAVAILABLE` 绝不计为候选人测试失败。
   - 生产环境（`NODE_ENV=production`）默认强制 Docker（Fail-Closed）且绝不静默降级；设置 `SANDBOX_REQUIRE_DOCKER=true` 时在所有环境无例外拒绝本地执行；仅在非生产本地开发（`NODE_ENV !== "production"` 且未设置 `SANDBOX_REQUIRE_DOCKER=true`）或显式声明 `SANDBOX_MODE=local-fallback` 与 `AIS_ALLOW_TRUSTED_LOCAL_FALLBACK=true`（如本地 E2E）时允许本地模式。
   - Local Fallback 仅限非生产本地开发与演示，使用独立临时目录、剥离宿主敏感环境变量、独立进程组 `SIGKILL` 超时强杀与 64 KB 输出截断。
2. **文件写入顺序与防伪造结果标记**：
   - 写入顺序严格为：候选人校验路径后的文件 -> 不可变测试文件覆盖 -> 不可变内置运行器脚本覆盖（拒绝 `../`、只读路径、隐藏测试路径与 `_ais_runner.*` 保留名）。
   - 每次执行生成随机 16 位 Hex `runNonce`，向运行器注入专属标记 `__AIS_RESULT_<runNonce>__:`；解析器仅认可匹配本次 `runNonce` 的结果行，且要求 `total > 0 && passed === total && exitCode === 0` 方可判为 `PASSED`（防止静态硬编码伪造；同容器内主动读取/篡改运行器作为残余风险记录于 [03-design-verification.md](./03-design-verification.md) 并由面试官代码审阅补偿）。
3. **精准单用例过滤（严格零模糊回退）**：
   - 前端点击单用例传递完整用例标识符（不截断类名/模块前缀）；`sanitizeTestNameFilter()` 白名单校验非法控制符，参数经环境变量或 `spawn` 参数数组传递（永不拼接 Shell）。
   - **Python**：优先严格精确匹配完整测试 ID `test.id() == filter`，次选唯一后缀匹配（多类同名歧义返回空集），零匹配不回退子串返回 `ERROR`；重写 `addSubTest` 确保子测试失败不会误判通过。
   - **TypeScript / JS**：对 `node:test` 使用严格大小写锚定正则 `^<escaped>$` 精确匹配，过滤文件级 `test:pass` 事件防止零匹配误判通过，零匹配返回 `ERROR`。
   - **Go**：按 `/` 分段锚定（`^seg1$/^seg2$`）传参至 `["test", "-json", "-run", regex, "./..."]`，并校验解析结果中包含与过滤名完全一致的用例，否则返回 `ERROR`。

## 2.10 混合自动评估与人工决策六阶段流水线
1. **阶段 1（抢占与冻结读取）**：单事务原子切换至 `EVALUATING` 并递增 `evaluationEpoch`；严格读取最近一次 `SUBMIT` `WorkspaceSnapshot`（作为冻结提交内容）、已揭示阶段 `revealedPhaseIds` 及冻结的 `evaluatorModel` 参数。
2. **阶段 2（阶段适用性过滤、隐藏测试与确定性指标）**：
   - 通过共享纯函数 `filterApplicableByPhases()` 与 `getApplicableRubric()` 过滤掉未揭示阶段专属的隐藏测试和 Rubric 维度（`RubricSchema` 强制至少存在一个基础维度；若适用隐藏测试为空则记为 `0/0` 不适用，绝不回退执行未揭示隐藏测试）。
   - 在冻结快照上执行公开测试与适用隐藏测试，并将 `evaluationEpoch` 写入 `ExecutionRun`。若隔离沙箱返回 `UNAVAILABLE`，立即中止评估并转为 `EVALUATION_FAILED`，绝不计为候选人测试失败。
3. **阶段 3（防注入提示词构造）**：评估器不挂载任何工具；所有候选人代码 Diff 与对话记录封装在 `<untrusted_candidate_diff>` 与 `<untrusted_chat_transcript>` 边界内；中性行为计数（`largePasteCount` / `tabBlurCount`）从打分模型输入中剔除，仅保留在报告与人工复核视图中。
4. **阶段 4（结构化生成与自动修复）**：调用冻结的评估模型对适用 Rubric 维度返回严格 JSON，经 `AiEvaluationOutputSchema` 校验；首次格式错误时自动执行最多 1 次结构修复重试。
5. **阶段 5（快照级证据核验与归一化计分）**：
   - `verifyEvidenceRefs()` 核验每条 `evidenceRefs`：`run:<id>` 必须归属本次运行、`chat:<id>` 必须归属本次对话、`file:<path>:L<n>` 必须匹配冻结快照中的真实文件路径且 `1 <= n <= 总行数`；**至少须包含 1 条具体产物引用（`run:`/`chat:`/`file:`），仅凭 `metric:` 不能独立成立**。若无具体有效引用，该维度标记 `insufficientEvidence: true` 且 `evidenceRefs = []`。
   - 依据 `computeAiWeightedScore()` 对适用维度按归一化权重确定性计算 0–100 总分；若任一适用维度标记 `insufficientEvidence: true`，自动总分置为 `null`（禁止自动计分，须由面试官人工补评）。
6. **阶段 6（代际条件原子写回与人工决策锁定）**：
   - 写回在单个 `prisma.$transaction()` 内原子执行 `updateMany({ where: { id: sessionId, status: "EVALUATING", evaluationEpoch: epoch } })` 与 `evaluationReport.upsert()`；若期间被恢复或重试导致 `count === 0`，静默丢弃过期结果。
   - 面试官在控制台（支持 `REVIEWED` 及 `EVALUATION_FAILED` 人工兜底模式）提交适用维度评分与决策时，单事务原子锁定 `DECIDED` 并持久化最终分与 `humanAiDelta`（纯人工或无完整自动分时为 `null`）。

## 2.11 品牌安全、离线报告与分析聚合
- **品牌校验与零闪烁渲染**：`BrandConfig` 在根布局 `layout.tsx` 服务端读取并注入 `<html>` CSS 自定义属性；颜色严格匹配 `/^#[0-9a-fA-F]{6}$/`；Logo 仅允许 `https://`、`http://`、站内相对路径 `/` 或 ≤ 256 KB 的 PNG/JPEG/WebP Data URI（拒绝 `javascript:` 与含脚本的 SVG）。
- **离线 HTML / Markdown 报告安全与完整性**：提交后的报告文件集合严格读取冻结 `SUBMIT` 快照（进行中读取当前工作区）；`formatPacketAsHtml()` 对全部非可信字段执行 `escapeHtml()`，附加 `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: https: http:;">`，上传的 Data URI 标志 100% 离线呈现，远程标志配置 `onerror` 自动回退至组织缩写徽标；两种格式均遍历完整冻结 Rubric，如实标出已揭示阶段、未揭示维度的 `N/A (Phase Unrevealed)`、证据不足维度的 `Insufficient evidence` 以及人工覆盖分值。
- **分析聚合口径**：`/api/admin/analytics` 统一按 PRD §5.9 聚合：完成率分母为 `startedAt !== null` 的已开始面试、分子包含 `EVALUATION_FAILED`；题目隐藏测试通过率按总通过用例数 ÷ 总适用用例数聚合（`hiddenPassedSum / hiddenTotalSum`，排除 `sandboxUnavailable`）；人机偏差排除 `aiWeightedScore === null` 的纯人工或证据不足决策。

## 2.12 验证与追溯
设计验证与完整 AC-01–AC-10 追溯矩阵见 [03-design-verification.md](./03-design-verification.md)，最新自动化测试实测数据见 [05-verification-report.md](./05-verification-report.md)。
