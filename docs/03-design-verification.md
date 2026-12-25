# 设计验证与红队审计（Design Verification）

- **审计对象**：[01-prd.md](./01-prd.md)、[02-design.md](./02-design.md)
- **审计目标**：逐项验证边界清晰度、安全隔离、并发一致性、评估可信度与失败降级，确保设计在不过度工程化的前提下满足所有产品验收标准。

---

## 1. PRD 与 Design 边界核验
| 核验项 | 验证结果 |
| :--- | :--- |
| `01-prd.md` 仅聚焦产品需求（无技术栈、框架、数据库、路由、代码符号泄漏） | **PASS** — 已清除所有技术选型、内部字段、路由与实现机制表述 |
| `02-design.md` 清晰分层为「顶层架构设计」与「详细设计」 | **PASS** — 第一部分覆盖系统上下文、信任边界、组件所有权、核心时序与决策取舍；第二部分覆盖模型、状态机、协议、沙箱与评估流水线 |
| 所有文档零迭代号/版本标签 | **PASS** — 仅保留业务领域概念（如题目内容冻结、多阶段题目） |

---

## 2. 安全、并发与可靠性红队核验矩阵

| 风险域 | 威胁或故障模式 | 强制设计防线 | 自动化验证方式 |
| :--- | :--- | :--- | :--- |
| **执行隔离（Fail-Closed）** | 生产环境 Docker 不可用时静默降级为宿主机无隔离进程 | `SANDBOX_REQUIRE_DOCKER=true` 或生产默认强制 Docker；不可用时直接返回 `UNAVAILABLE` 拒绝静默降级 | `@ais/sandbox` Fail-Closed 单测 |
| **测试结果伪造** | 候选人代码打印固定标记 `__AIS_RESULT__:` 伪造 100% 通过 | 每次运行生成 16 位随机 Hex `runNonce` 构造专属结果标记，且强制校验 `total > 0 && passed === total && exitCode === 0` | `@ais/sandbox` 伪造标记单测 |
| **单用例误匹配与注入** | `test_add` 子串误命中 `test_add_many`，或 filter 注入 Shell 命令 | 白名单字符校验 + `spawn` 参数数组/环境变量传参；Python/Node/Go 优先精确匹配目标测试名 | `@ais/sandbox` 精准过滤单测 |
| **隐藏阶段泄露与覆盖** | 未揭示阶段泄露给候选人或编码 AI；揭示时覆盖候选人已编辑文件 | `toCandidateSessionDTO()` 与 `buildCodingPrompt()` 白名单隔离；`REVEAL_PHASE` 对非只读已有文件保留候选人编辑不覆盖 | `@ais/web` DTO 隔离单测 + E2E |
| **恢复面试与旧评估竞争** | 面试官在评估中恢复面试，在途旧评估完成后覆盖新提交 | `InterviewSession.evaluationEpoch` 恢复时原子递增；评估写回前条件校验 `status=EVALUATING && evaluationEpoch=epoch`，失配即丢弃 | `@ais/shared` 状态机单测 + 评估代际逻辑校验 |
| **事件序号倒序漏发** | `lastSeq` 与 `TimelineEvent` 分离写入导致后提交小序号被 `seq > lastSentSeq` 永久跳过 | `appendTimelineEvent()` 在单个 `prisma.$transaction()` 内完成序号递增与事件落库 | `@ais/web` 事务事件总线审计 + E2E |
| **在线心跳污染审计日志** | 高频心跳写入 `TimelineEvent` 导致审计表膨胀 | 心跳仅更新 `candidateLastSeenAt/candidateActiveFile`，通过易失内存总线实时推送 `presence` 事件，不写入 `TimelineEvent` | 接口审计 + E2E |
| **并发 AI 回合与预算越界** | 同一会话并发发送多条提问覆盖内存流或突破额度；上游诊断泄漏密钥 | `ActiveTurnStore` 单会话并发互斥（返回 `409`）；原子 `updateMany` 预留与失败退还；分离上下文窗口与会话累计预算；诊断统一脱敏 | `@ais/ai` 单测 + API 校验 |
| **评估器提示词注入与幻觉引用** | 候选人代码/对话嵌入恶意指令干扰打分，或模型编造 `run:`/`chat:`/`file:` 引用 | 评估器无工具权限；不可信数据封装在 `<untrusted_*>` 边界内；落库前逐条核验引用真实归属当前会话，剔除伪造引用 | `@ais/ai` 证据核验与防注入单测 |
| **绑定重置滞留连接** | 面试官重置绑定后，旧浏览器仍保持 SSE 监听 | `RESET_CANDIDATE_BINDING` 清空绑定哈希并推送 `BINDING_RESET` 立即关闭旧候选人 SSE 流 | 流控逻辑审计 + E2E |
| **离线报告与品牌 XSS** | 品牌颜色/Logo 注入脚本，或离线 HTML 内嵌候选人代码导致员工端 XSS | 严格 Hex 与 Logo MIME/大小白名单；全量 `escapeHtml()` + 严格内联 CSP 头 | `@ais/shared` 校验单测 + 导出验证 |

---

## 3. 验证结论
- **结论**：**PASS** — 所有 P0/P1 安全边界、并发竞争、评估可信度与文档分离要求均已闭环落实，无过度设计。
