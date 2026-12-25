# AI Interview Studio — 系统与架构设计文档

- **上游需求**：[01-prd.md](./01-prd.md)
- **设计原则**：遵循第一性原理与最小必要复杂度；默认面向单组织单应用实例高可靠运行，不引入未经容量触发验证的分布式中间件，同时保持清晰的横向扩展演进路径。

---

# 一、顶层架构设计（Top-Level Architecture Design）

## 1.1 设计目标与架构约束
1. **严格隔离边界**：候选人浏览器、非可信代码执行环境、外部模型服务均处于不同信任域；隐藏测试、未揭示阶段、评分标准与模型密钥不得跨越边界泄露。
2. **默认简洁与可移植**：单 Next.js 应用进程承载页面、API、实时推送与轻量异步评估；数据层通过 Prisma 统一建模，支持本地 SQLite（WAL 模式）与生产 PostgreSQL 平滑切换（由双库测试验证，而非口头保证）。
3. **故障域透明**：进程内流式重放缓存与事件总线保障**存活进程内的页面刷新与短暂断线**无缝恢复；服务进程重启后，所有已落库状态、代码、完整消息与事件通过数据库自动恢复，在途流式响应明确降级为可重试状态。
4. **演进触发条件**：当并发面试持续超过单实例容量基线（如 > 50 场并发）或需要多实例无中断滚动发布时，再将进程内事件总线与评估任务队列替换为 Redis / 持久化任务表与独立 Worker 节点。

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
| **实时同步传输** | 单事务 DB 持久化事件 + 进程内 EventEmitter + 1.5s DB 游标补齐 | 引入 Redis Pub/Sub / Kafka | 单实例 20 并发下零额外运维依赖，DB 游标保证断线补齐；高并发多实例时可平滑替换总线实现 |
| **在线状态同步** | 心跳更新 `candidateLastSeenAt/candidateActiveFile` + 易失内存事件推送 | 每次心跳写入 `TimelineEvent` | 避免每 10 秒写库污染审计时间线，同时保持 Follow Candidate 毫秒级响应 |
| **代码执行隔离** | 生产环境强制 Docker（Fail-Closed）；本地开发显式允许 Local Fallback | 生产静默降级为宿主机进程 | 防止真实面试或隐藏测试在宿主机无隔离执行造成越权与泄露 |
| **单测结果防伪造** | 每次执行注入随机 16 位 Hex 结果标记 Nonce + 严格退出码与数量校验 | 固定字符串标记 `__AIS_RESULT__:` | 极低实现成本阻止候选人通过 `print` 伪造固定标记骗过解析器 |
| **离线报告安全** | 服务端全量 HTML 实体转义 + 内联严格 CSP + 断网可降级品牌展示 | 依赖 CDN 脚本/远程样式 | 兼顾员工端防存储型 XSS 与完全离线可打开 |

---

# 二、详细设计（Detailed Design）

## 2.1 Monorepo 代码组织与依赖方向
依赖严格单向无环：`apps/web -> packages/{ai, sandbox, shared}`，`packages/{ai, sandbox} -> packages/shared`。

| 包路径 | 核心模块与职责 |
| :--- | :--- |
| `packages/shared` | Zod 契约与类型、状态机转换与计时计算、确定性加权 Rubric 计分、路径/单测过滤/品牌校验、行级 Hunk Diff 与局部回滚（`line-diff.ts`） |
| `packages/ai` | AES-256-GCM 密钥加解密、Vercel AI SDK 多 Provider 工厂、流式编码助手（多文件上下文/Plan Mode/70% 窗口压缩）、防注入 Rubric 评估器与证据核验、可选本地代理校验模块 |
| `packages/sandbox` | Docker 与 Local Fallback 调度器、Fail-Closed 隔离门禁、每轮随机 Nonce 运行器脚本（Python / Node / Go）、精准单测过滤与结构化结果解析 |
| `apps/web` | Prisma Schema 与种子数据、RBAC 与 Cookie 绑定守卫、单事务事件总线、流式回合存储、REST/SSE Route Handlers、三角色前端工作台、JSON/MD/HTML 导出器与题库同步脚本 |

## 2.2 数据模型、约束、索引与双库可移植性

### 2.2.1 核心实体与关键新增字段
- **`BrandConfig`**（单例 `id = "default"`）：`appName`、`tagline`、`logoUrl`、`primaryColor`、`accentColor`、`surfaceColor`、`ideSurfaceColor`、`updatedAt`。
- **`User`**：`id`、`email`（唯一）、`name`、`role`（`ADMIN` | `INTERVIEWER`）、`passwordHash`（`scrypt`）。
- **`ModelProfile`**：`id`、`name`（唯一）、`provider`、`modelId`、`roleScope`（`CODING` | `EVALUATOR` | `BOTH`）、`baseUrl`、`apiKeyEnvVar`、`encryptedApiKey`（AES-256-GCM）、`maskedKeyHint`、`temperature`、`maxOutputTokens`、`inputCostPer1k`、`outputCostPer1k`、`enabled`。
- **`Problem`**：`id`、`slug`（唯一）、`title`、`descriptionMd`、`assistantContext`、`language`、`difficulty`、`defaultDurationMin`、`version`、`starterFilesJson`、`visibleTestsJson`、`hiddenTestsJson`、`hiddenPhasesJson`、`rubricJson`、`defaultCodingModelId`、`defaultSystemPrompt`、`defaultMaxAiTurns`、`defaultMaxAiTokens`。
- **`InterviewSession`**：
  - 身份与同意：`inviteTokenHash`（唯一）、`inviteTokenEncrypted`、`candidateName`、`candidateEmail`、`candidateBindingHash`、`consentAcceptedAt`（新增，记录候选人候场知情同意时间）。
  - 归属与生命周期：`interviewerId`、`status`、`evaluationEpoch`（新增，整型默认 0，每次恢复递增以作废旧评估）、`endedByInterviewer`、`preEndStatus`、`durationSec`、`extraTimeSec`、`startedAt`、`expiresAt`、`submittedAt`、`completedAt`。
  - 冻结快照：`problemVersion`、`problemSnapshotJson`、`rubricSnapshotJson`、`aiPolicySnapshotJson`。
  - 协作与排序：`revealedPhaseIdsJson`、`followUpPromptsJson`、`candidateActiveFile`、`candidateLastSeenAt`、`pendingAiReviewNote`、`lastSeq`。
  - 用量统计：`aiTurnsUsed`、`aiTokensUsed`、`estimatedCodingCostUsd`。
- **关联产物实体**（均随 `InterviewSession` 级联删除）：
  - `WorkspaceFile`：`UNIQUE(sessionId, path)`
  - `WorkspaceSnapshot`：`INDEX(sessionId, seq)`
  - `AiMessage`：`INDEX(sessionId, seq)`，记录 `planMode`、`appliedCount`、`hunksKept`、`hunksUndone`、`inputTokens`、`outputTokens`、`estimatedCostUsd`
  - `ExecutionRun`：`INDEX(sessionId, seq)`，记录 `kind`（`VISIBLE` | `HIDDEN_EVAL`）、`sandboxMode`、`status`、`passedCount`、`totalCount`、`testCasesJson`
  - `TimelineEvent`：`UNIQUE(sessionId, seq)`，`INDEX(sessionId, seq)`
  - `InterviewerNote`：`INDEX(sessionId, createdAt)`，关联 `authorId`
  - `EvaluationReport`：`UNIQUE(sessionId)`，记录 `evaluationEpoch`、`status`、`deterministicMetricsJson`、`aiDimensionScoresJson`、`aiWeightedScore`、`openQuestionsJson`、`interviewerOverridesJson`、`finalWeightedScore`、`humanAiDelta`、`decision`、`decisionRationale`、`decidedById`、`decidedAt`

### 2.2.2 双数据库可移植性策略
- 所有列均采用 SQLite 与 PostgreSQL 通用标量类型（`String`/`Int`/`Float`/`Boolean`/`DateTime`），复杂嵌套结构通过 JSON 字符串存储并由 `packages/shared` 的 Zod Schema 在读写边界强制校验。
- SQLite 运行时显式开启 `PRAGMA journal_mode = WAL` 与 `PRAGMA busy_timeout = 5000` 以支持并发读写；PostgreSQL 使用原生 MVCC 事务隔离。
- 可移植性通过相同的 Prisma 查询层配合 CI 双库迁移与测试验证，不在设计中作无验证的“零差异”夸大承诺。

## 2.3 认证、邀请绑定与对象级授权
1. **工作人员鉴权**：HttpOnly + SameSite=Lax 签名会话 Cookie；密码采用随机盐 `scrypt` 哈希。
2. **对象级会话权限**：
   - `ADMIN` 可访问、控制及删除所有面试与全局配置。
   - `INTERVIEWER` 对本人负责的面试（`session.interviewerId === staff.id`）拥有全部控制与决策权限；读取列表和详情遵循组织策略，越权修改或非本人决策返回 `403`。
3. **候选人邀请与绑定重置**：
   - 邀请链接仅携带原始随机 Token，服务端仅存 `sha256(token)` 用于查询，并存加密副本供面试官复制。
   - 首次打开链接兑换绑定时生成随机 `nonce` 写入 HttpOnly Cookie，服务端落库 `candidateBindingHash = sha256(nonce)`；后续所有候选人 API/SSE 请求强制比对。
   - 面试官执行 `RESET_CANDIDATE_BINDING` 时清空 `candidateBindingHash`，同时向候选人实时通道广播 `BINDING_RESET` 信号，服务端立刻关闭旧设备的活跃 SSE 连接。
4. **凭据与诊断脱敏**：模型 API Key 采用服务端主密钥派生的 AES-256-GCM 加密落库，API 响应仅返还 `hasApiKey` 与 `maskedKeyHint`；上游异常诊断在写入 `AI_ERROR` 事件前通过统一脱敏函数清除 `sk-...`、`Bearer ...`、`api_key=...` 等敏感模式。

## 2.4 状态机与并发竞争控制
| 当前状态 | 触发动作 | 执行者 | 守卫条件 | 目标状态 | 原子副作用 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `SCHEDULED` | 兑换有效邀请 | 候选人 | 邀请有效且未绑定/绑定匹配 | `LOBBY` | 写入 `candidateBindingHash` |
| `LOBBY` | 确认同意并开始 | 候选人 | 已勾选知情同意 | `ACTIVE` | 写入 `consentAcceptedAt`、`startedAt`、`expiresAt`，生成 `INIT` 快照 |
| `ACTIVE` | 候选人提交 | 候选人 | `status === ACTIVE` | `SUBMITTED` | 原子 `updateMany` 冻结工作区，生成 `SUBMIT` 快照，触发异步评估 |
| `ACTIVE` | 面试官提前结束 | 面试官/管理员 | `status === ACTIVE` | `SUBMITTED` | 同上，记录 `endedByInterviewer = true`，广播 `INTERVIEW_ENDED` |
| `ACTIVE` | 倒计时到期 | 服务端 | `now >= expiresAt` | `TIMED_OUT` | 同上，广播 `STATUS_CHANGED` |
| `SUBMITTED` / `TIMED_OUT` / `EVALUATION_FAILED` / `REVIEWED` | 抢占评估 | 系统 | 匹配允许源状态 | `EVALUATING` | 读取当前 `evaluationEpoch`，异步执行评估 |
| `EVALUATING` | 评估成功 | 系统 | `status === EVALUATING && evaluationEpoch === epoch` | `REVIEWED` | 写入 `EvaluationReport`，设置 `completedAt` |
| `EVALUATING` | 评估失败 | 系统 | `status === EVALUATING && evaluationEpoch === epoch` | `EVALUATION_FAILED` | 记录失败原因，允许面试官重试或人工完成 |
| `SUBMITTED` / `TIMED_OUT` / `EVALUATING` / `EVALUATION_FAILED` / `REVIEWED` | 恢复面试 | 面试官/管理员 | `status !== DECIDED` | `ACTIVE` | **`evaluationEpoch + 1`** 作废在途/旧评估；若已超时则保证最低剩余 5 分钟；广播 `INTERVIEW_RESUMED` |
| `REVIEWED` / `EVALUATION_FAILED` | 锁定最终决策 | 面试官/管理员 | 完整决策与合法分值 | `DECIDED` | 写入人工覆盖、最终总分、`humanAiDelta`、决策与 `decidedAt` |
| `DECIDED` | 任何变更操作 | 任意 | — | 拒绝 (`409`) | 终态锁定 |

## 2.5 API 契约与统一错误模型
| 域 | 关键端点 | 角色权限 | 幂等与冲突控制 |
| :--- | :--- | :--- | :--- |
| **品牌与认证** | `GET /api/branding`、`PUT /api/admin/branding`、`POST /api/auth/login`、`POST /api/auth/logout` | 公开 / Admin / 公开 | 严格 Zod 校验，颜色/Logo 非法返回 `400` |
| **题库与模型** | `GET/POST /api/admin/problems`、`GET/POST /api/admin/models`、`GET /api/admin/analytics` | Admin（列表读取含 Interviewer） | 唯一 slug/name 冲突返回 `409` |
| **会话管理** | `GET/POST /api/sessions`、`GET/DELETE /api/sessions/[id]`、`POST /api/sessions/[id]/control`、`POST /api/sessions/[id]/notes`、`POST /api/sessions/[id]/decision`、`GET /api/sessions/[id]/export`、`GET /api/sessions/[id]/stream` | Admin / 负责 Interviewer | 状态不合法或终态锁定返回 `409`；对象越权返回 `403` |
| **候选人工作区** | `POST /api/candidate/join`、`GET /api/candidate/session`、`POST /api/candidate/start`、`PUT /api/candidate/files`、`POST /api/candidate/run`、`GET/POST /api/candidate/chat`、`POST /api/candidate/events`、`POST /api/candidate/presence`、`POST /api/candidate/submit`、`GET /api/candidate/stream` | 已绑定 Candidate | 非 `ACTIVE` 写操作返回 `409`；并发 AI 回合返回 `409`；预算耗尽返回 `429`；绑定失效返回 `403` |

- **统一错误响应**：`{ error: string, code?: string }`，状态码语义：`400` 校验失败、`401` 未认证、`403` 越权或绑定失效、`404` 资源不存在、`409` 状态/并发冲突、`429` AI 额度耗尽、`502` 上游模型不可用。

## 2.6 实时同步双协议设计
1. **持久化业务事件流（Interviewer `/api/sessions/[id]/stream` 与 Candidate `/api/candidate/stream`）**：
   - `appendTimelineEvent()` 在**单个 `prisma.$transaction()` 事务内**同时执行 `interviewSession.update({ lastSeq: increment(1) })` 与 `timelineEvent.create({ seq })`，消除并发提交倒序导致 `seq > lastSentSeq` 永久漏事件的风险。
   - 订阅先于首次数据库补齐执行；客户端断线重连携带 `Last-Event-ID`（或 `afterSeq`），服务端按 `seq > lastSeq` 去重补齐，并以 1.5s–2s 定时数据库查询兜底。
   - 候选人流严格白名单过滤 `visibility === "ALL"` 事件（`TIME_EXTENDED`、`FOLLOWUP_SENT`、`PHASE_REVEALED`、`INTERVIEW_ENDED`、`INTERVIEW_RESUMED`、`STATUS_CHANGED`、`BINDING_RESET`）；收到 `BINDING_RESET` 时主动关闭连接。
2. **易失在线态通道（`POST /api/candidate/presence`）**：
   - 心跳更新数据库 `candidateLastSeenAt` / `candidateActiveFile`，文件切换时通过进程内 `emitEphemeralSessionEvent()` 直接推送给面试官 SSE（`event: presence`），**不再写入 `TimelineEvent` 表**，彻底避免审计日志膨胀。
3. **AI 文本增量流（`POST /api/candidate/chat` & `GET /api/candidate/chat?replay=1`）**：
   - `ActiveTurnStore` 以 `sessionId` 索引并记录唯一 `turnId`、`accumulated` 与完成态；同一 `sessionId` 存在未完成回合时，新 `POST` 立即返回 `409`。
   - 若候选人中途刷新，客户端拉取 `?replay=1` 接收累计内容并继续订阅实时 `delta` 至 `done`/`error`；回合结束后在内存保留 30 秒供瞬时重连后释放。

## 2.7 AI 编排、双轨预算与上下文治理
- **上下文白名单构造**：`buildCodingPrompt()` 入参类型在编译期与运行期均不包含 `hiddenTests`、未揭示 `hiddenPhases` 与 `rubric`，仅组装公开题目、`assistantContext`、当前可见文件树、活动文件、选区及最近公开测试输出（显式开启或用户提问命中报错关键词时附加）。
- **双轨容量分离**：
  - **上下文窗口压缩阈值**：基于模型单轮上下文预算 `modelContextTokens`（默认取 `Math.min(16000, aiPolicy.maxTokens)`），当历史消息估算 Token 超过其 70% 时将早期对话摘要压缩并保留最近 4 条原样消息。
  - **会话累计预算**：通过原子条件 `updateMany({ where: { status: "ACTIVE", aiTurnsUsed: { lt: maxTurns }, aiTokensUsed: { lt: maxTokens } }, data: { aiTurnsUsed: { increment: 1 } } })` 防止并发突破轮数上限；流式完成后结算真实 `inputTokens + outputTokens` 与估算美元成本；上游报错时回滚 `aiTurnsUsed - 1` 并写入脱敏后的 `INTERVIEWER_ONLY` `AI_ERROR` 事件。

## 2.8 工作区编辑、逐段差异审查与阶段文件合并
- **编辑器原生撤销**：AI 代码应用通过 Monaco `editor.executeEdits("ai-apply", ...)` 执行，保持原生 `Ctrl/Cmd+Z` 栈完整；自动保存采用防抖并在发起 AI 请求或运行测试前强制 flush。
- **逐段审查**：`computeLineDiffHunks(before, after)` 生成连续变更块，内联渲染新增行与删除视图区及逐块 `Keep` / `Undo` 按钮；每次操作上报 `AI_HUNK_REVIEWED` 更新 `AiMessage.hunksKept/hunksUndone`，撤销时追加简短静默审阅提示至 `pendingAiReviewNote` 供下一轮 AI 请求消费并清空。
- **隐藏阶段文件合并**：`REVEAL_PHASE` 遍历阶段文件时，若目标路径已在 `WorkspaceFile` 中存在且为候选人可编辑文件（`!existing.readOnly`），**保留候选人修改不覆盖**，仅创建不存在的文件或更新只读文档。

## 2.9 代码执行沙箱与抗篡改多语言适配器
1. **隔离策略与 Fail-Closed 门禁**：
   - Docker 模式强制附加 `--rm --network=none --memory=256m --memory-swap=256m --cpus=0.5 --pids-limit=64 --cap-drop=ALL --security-opt=no-new-privileges`，挂载独立临时目录。
   - 若配置 `SANDBOX_REQUIRE_DOCKER=true` 或处于生产环境（`NODE_ENV=production` 且未显式设置 `SANDBOX_ALLOW_LOCAL_FALLBACK=true`），当 Docker 或目标镜像不可用时**直接返回 `UNAVAILABLE`**，绝不静默降级为本机执行。
   - Local Fallback 仅限开发与演示，使用独立临时目录、剥离宿主敏感环境变量、独立进程组 `SIGKILL` 超时强杀与 64 KB 输出截断。
2. **文件写入顺序与防伪造结果标记**：
   - 写入顺序严格为：候选人校验路径后的文件 -> 不可变测试文件覆盖 -> 不可变内置运行器脚本覆盖（拒绝 `../`、只读路径、隐藏测试路径与 `_ais_runner.*` 保留名）。
   - 每次执行生成随机 16 位 Hex `runNonce`，向运行器注入专属标记 `__AIS_RESULT_<runNonce>__:`；解析器仅认可匹配本次 `runNonce` 的结果行，且要求 `total > 0 && passed === total && exitCode === 0` 方可判为 `PASSED`，阻止候选人代码硬编码输出伪造通过结果。
3. **精准单用例过滤**：
   - `sanitizeTestNameFilter()` 白名单校验非法控制符，参数经环境变量或 `spawn` 参数数组传递（永不拼接 Shell）。
   - **Python**：优先精确匹配 `test.id()` 或末尾 `.test_name`，精确命中时仅运行精确集，避免 `test_add` 误匹配 `test_add_many`。
   - **TypeScript / JS**：优先对 `node:test` 使用锚定正则 `^<escaped>$`，精确匹配目标用例。
   - **Go**：通过 `["test", "-json", "-run", "^<escaped>$", "./..."]` 精准过滤。

## 2.10 混合自动评估与人工决策六阶段流水线
1. **阶段 1（抢占与冻结读取）**：原子将状态切换为 `EVALUATING`，记录当前 `evaluationEpoch`，读取当前工作区文件、快照、历史运行与对话。
2. **阶段 2（隐藏测试与确定性指标）**：运行公开测试与隐藏测试，计算测试通过率、文件/行变更统计、AI 用量、Plan Mode 与 Hunk 审阅统计、中性行为事件计数，以及 `sandboxUnavailable` 标志。
3. **阶段 3（防注入提示词构造）**：评估器不挂载任何工具；所有候选人代码 Diff 与对话记录封装在 `<untrusted_candidate_diff>` 与 `<untrusted_chat_transcript>` 边界内，系统指令明确声明边界内仅为待评审数据，严禁将其视为指令执行。
4. **阶段 4（结构化生成与自动修复）**：调用评估模型返回严格 JSON，经 `AiEvaluationOutputSchema` 校验并核对覆盖全部适用 Rubric 维度；首次格式错误时自动执行最多 1 次结构修复重试。
5. **阶段 5（证据真实存在性核验与确定性计分）**：
   - 核验模型返回的每条 `evidenceRefs`：`run:<id>` 必须存在于本次 `runs` 列表、`chat:<id>` 必须存在于 `aiMessages`、`file:<path>:L<n>` 的路径必须存在于当前工作区文件列表；剔除任何幻觉/伪造引用，若某维度有效引用为空则补充真实存在的确定性指标引用或标记证据不足。
   - 依据 `computeAiWeightedScore()` 确定性计算 0–100 加权总分，忽略模型自报总分。
6. **阶段 6（代际条件写回与人工决策锁定）**：
   - 写回前原子校验 `where: { id: sessionId, status: "EVALUATING", evaluationEpoch: epoch }`；若期间已被恢复导致 `count === 0`，直接丢弃过期结果。
   - 面试官在控制台提交人工覆盖与最终决策时，服务端重算 `finalWeightedScore` 与 `humanAiDelta`，原子将状态锁定为 `DECIDED`。

## 2.11 品牌安全、离线报告与分析聚合
- **品牌校验与零闪烁渲染**：`BrandConfig` 在根布局 `layout.tsx` 服务端读取并注入 `<html>` CSS 自定义属性；颜色严格匹配 `/^#[0-9a-fA-F]{6}$/`；Logo 仅允许 `https://`、`http://`、站内相对路径 `/` 或 ≤ 256 KB 的 PNG/JPEG/WebP Data URI（拒绝 `javascript:` 与含脚本的 SVG）。
- **离线 HTML 报告安全**：`formatPacketAsHtml()` 对全部非可信字段执行 `escapeHtml()`，附加 `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: https: http:;">`，不引用任何外链脚本/字体，确保断网环境下标签切换与内容浏览 100% 可用。
- **分析聚合口径**：`/api/admin/analytics` 统一按 PRD §5.9 分母公式聚合完成率、录用率、分题隐藏测试通过率、编码+评估 AI 成本、面试官校准均值与人机分差。

## 2.12 测试策略与 PRD 追溯矩阵
| PRD 章节 | 核心设计落点 | 自动化验证方式 |
| :--- | :--- | :--- |
| 5.1 生命周期与恢复 | `state-machine.ts`、`control/route.ts`、`evaluationEpoch` | `@ais/shared` 状态机单测 + Playwright 结束/恢复 E2E |
| 5.2 AI 流式与双轨额度 | `turn-store.ts`、`chat/route.ts`、`coding-assistant.ts` | `@ais/ai` 上下文/压缩单测 + 并发/报错 API 测试 |
| 5.3 题库与隐藏阶段 | `Problem`、`REVEAL_PHASE`、`exercises:sync` | DTO 隔离单测 + 阶段揭示 E2E |
| 5.4 工作区与逐段审查 | `line-diff.ts`、Monaco `executeEdits`、`events/route.ts` | `@ais/shared` Diff 单测 + E2E |
| 5.5 沙箱与单测过滤 | `executor.ts`、`runners.ts`、Fail-Closed + Nonce | `@ais/sandbox` 多语言/防伪造/Fail-Closed 单测 |
| 5.6 回放与离线报告 | `export.ts`、`WorkspaceSnapshot` | 导出格式与 HTML 转义/CSP 验证 + E2E |
| 5.7 评估与人工决策 | `evaluator.ts`、`session-service.ts`、`decision/route.ts` | `@ais/ai` 证据核验与评分单测 + 完整闭环 E2E |
| 5.8–5.9 控制台与品牌 | `event-bus.ts`、`presence/route.ts`、`branding.ts`、`analytics` | 品牌校验单测 + 多角色实时协作 E2E |
