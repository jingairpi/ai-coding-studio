# 设计验证与红队审计（Design Verification）

- **审计对象**：[01-prd.md](./01-prd.md)、[02-design.md](./02-design.md)
- **实测报告**：[05-verification-report.md](./05-verification-report.md)
- **验证原则**：仅当自动化测试完整覆盖全部语言/环境与反例时才标为 **`Verified`**；凡核心不变量已在源码落位并覆盖单元/主路径、但尚缺特定并发、Docker 容器、Go 二进制或离线浏览器实测者，一律诚实标为 **`Partial`** 并逐条登记至 [04-implementation-plan.md](./04-implementation-plan.md)。

---

## 1. 文档规范与边界核验
| 核验项 | 状态 | 说明 |
| :--- | :---: | :--- |
| `01-prd.md` 仅包含纯产品需求（零技术栈/协议/路由/代码符号泄漏） | **Verified** | 正则巡检与多轮双盲交叉审阅确认无工程实现泄漏 |
| `02-design.md` 清晰分层为「顶层架构设计」与「详细设计」 | **Verified** | 两层边界清晰，与当前代码实现及 Schema 一致 |
| 全套文档零迭代号与发布版本标签 | **Verified** | 仅保留领域概念（题目冻结、多阶段题目） |

---

## 2. 验收场景追溯与失败反例核验矩阵（AC-01 – AC-10）

| 验收项 | 核心设计不变量 | 检验的失败反例 | 自动化证据 / 测试位置 | 状态 |
| :--- | :--- | :--- | :--- | :---: |
| **AC-01** 未揭示阶段隔离与非覆盖揭示 | `toCandidateSessionDTO()` 与 `buildCodingPrompt()` 白名单屏蔽；`REVEAL_PHASE` 事务内校验 `status === ACTIVE` 且仅更新 `existing.readOnly` 文件，绝不覆盖候选人编辑 | 未揭示文件泄露；提交后揭示篡改评分范围；同名文件覆盖候选人编辑 | `apps/web/test/security-dto.test.ts`（DTO 隔离）+ `apps/web/e2e/full-interview-loop.spec.ts`（实时揭示）；同名文件冲突与非 `ACTIVE` 拒绝集成测试待补充 | **Partial** |
| **AC-02** 重复提交、多文件保存与结束竞争 | 前端按文件独立防抖并在提交前刷盘所有脏文件（失败阻断提交）；`freezeSubmissionAndCreateSnapshot()` 单事务原子切换状态并写入 `SUBMIT` 快照；`PUT /api/candidate/files` 同事务校验 `ACTIVE && now < expiresAt` | 快速切文件丢失前文件修改；连续双击提交；保存与提交交错越过冻结边界 | `packages/shared/test/shared.test.ts`（状态机）+ `apps/web/e2e/full-interview-loop.spec.ts`（主提交链路）；多文件失败阻断与并发交错压测待补充 | **Partial** |
| **AC-03** 恢复面试与旧评估隔离 | 每次评估抢占与每次恢复均原子递增 `evaluationEpoch`；恢复清理未决策旧报告，失败时清空旧分数；评估仅读冻结 `SUBMIT` 快照并单事务条件写回；旧任务结束自动补触发新提交 | 评估中恢复后旧任务覆写新报告、旧分数混入人工决策、或快速重提漏触发评估 | `packages/shared/test/shared.test.ts`（`EVALUATING -> ACTIVE` 转换）；并发评估交错集成测试待补充 | **Partial** |
| **AC-04** 绑定重置即时失权与对象授权 | `RESET_CANDIDATE_BINDING` 清空绑定哈希并仅经易失通道推送 `BINDING_RESET` 关流；`GET /api/sessions`、`GET/DELETE [id]`、`stream`、`export`、`notes`、`control`、`decision` 全面校验对象归属与笔记作者 | 旧浏览器复用绑定；新浏览器回放历史自断连；非负责面试官越权读写/导出他人笔记 | `apps/web/e2e/full-interview-loop.spec.ts`（双浏览器绑定拒绝提示）；重置重绑流控与跨面试官 `403` 集成测试待补充 | **Partial** |
| **AC-05** AI 并发互斥、联合预算与错误分流 | `tryAcquireInFlightSlot()` 同步互斥；调用前联合估算输入+钳位输出（含 Mock 截断）与独立上下文窗口；同页断流自动尝试 `?replay=1` 续接；诊断经 `redactDiagnosticSecrets()` 脱敏 | 并发双发绕过互斥；单轮输入+输出超支；上游密钥漏进诊断事件 | `apps/web/test/security-dto.test.ts`（同步互斥）+ `packages/ai/test/ai.test.ts`（脱敏）；真实 LLM 流式断线续接与精准计费边界集成测试待补充 | **Partial** |
| **AC-06** 单用例精准执行（零模糊回退） | 前端传递完整用例名；Python 优先完整 ID 且拒绝歧义后缀、追踪 `subTest` 失败；Node 严格大小写且过滤文件级 `test:pass`；Go 按 `/` 分段锚定；零匹配返回 `ERROR` | `test_add` 误跑 `test_add_many`；Python `subTest` 失败误判通过；TS 零匹配误判 `1/1 PASSED`；参数注入 Shell | `packages/sandbox/test/sandbox.test.ts`（Python 含 `subTest` 与 TypeScript 精确/零匹配、Go 分段正则与 JSON 解析、注入拦截）；本地无 Go 运行时，Go 实跑单测待在容器环境补充 | **Partial** |
| **AC-07** 强制隔离、容器强杀与 Fail-Closed | 生产默认强制 Docker，容器以宿主机 UID/GID 运行，超时异步 `docker rm -f` 强杀，退出码 `125–127` 归类为 `UNAVAILABLE`；`SANDBOX_REQUIRE_DOCKER=true` 无例外拒绝本地执行；评估期沙箱不可用转 `EVALUATION_FAILED` 不计为候选人失败 | 生产无 Docker 静默降级；死循环容器超时残留；Docker 引擎故障计为候选人失败 | `packages/sandbox/test/sandbox.test.ts`（`SANDBOX_REQUIRE_DOCKER=true` Fail-Closed + `125–127` 故障归类单测）；真实 Linux Docker 守护进程实跑与超时容器清理冒烟待在目标主机验证 | **Partial** |
| **AC-08** 证据核验、人工兜底与决策锁定 | `verifyEvidenceRefs()` 校验快照行号且要求至少 1 条具体产物引用（仅 `metric:` 不足）；存在 `insufficientEvidence` 时 `aiWeightedScore = null`；单事务原子锁定 `DECIDED` 且全控制动作 `409`；控制台支持 `EVALUATION_FAILED` 人工评分 | LLM 幻觉 `file:L999` 或仅报 `metric:` 混过计分；锁定后再次改分或触发控制 | `packages/ai/test/ai.test.ts`（行号边界 + 仅 `metric:` 拒收）+ `packages/shared/test/shared.test.ts`（`insufficientEvidence` 返回 `null` + 人工兜底计分）+ E2E 主决策流；锁定后并发拒绝集成测试待补充 | **Partial** |
| **AC-09** 离线品牌安全报告 | 全量 `escapeHtml()` + 严格 CSP；遍历完整 Rubric 输出已揭示阶段、`N/A (Phase Unrevealed)`、`Insufficient evidence` 及人工覆盖分；上传 Data URI 100% 离线呈现，远程 Logo 配置 `onerror` 回退组织缩写 | 候选人代码嵌入 `<script>` 触发 XSS；纯人工或证据不足维度在报告中缺失/误导 | `apps/web/test/security-dto.test.ts`（XSS 转义、CSP、证据不足与未揭示阶段渲染校验）+ E2E 导出端点；断网浏览器交互与远程标志降级实测待补充 | **Partial** |
| **AC-10** 渐进阶段公平归一化 | `RubricSchema` 强制至少存在一个基础维度；`filterApplicableByPhases()` 与 `getApplicableRubric()` 过滤未揭示测试与维度，零适用隐藏测试不回退执行全部测试；题库同步支持 `hiddenTestPhases`；分析看板按总通过用例÷总适用用例聚合 | 未揭示 30% 阶段拉低总分或污染隐藏测试分母 | `packages/shared/test/shared.test.ts`（基础维度校验 + 70% 归一化 + 隐藏测试过滤单测）；完整端到端阶段跳过评估流水线测试待补充 | **Partial** |
| **AC-11** 多用户并发多会话与 K8s 多副本隔离 | `/api/admin/users` 多用户管理（事务化防误删最后 Admin、防删有审计记录账号、改密即刻吊销旧会话）；数据库原子租约与周期续期/30s 过期回收；跨副本 SSE 严格由有序 DB 读取推进 `lastSeq`；`k8s-executor.ts` 独立 Pod 名+PAX tar+首尾截断+区分启动/运行超时+`ais-sandbox` Deny-All `NetworkPolicy` 与 GC CronJob | 多面试官并发串扰或越权访问；跨副本 SSE 跳序丢事件；多副本启动恢复误杀或漏回收评估；K8s 不可调度/503/日志失败/OOM/长路径/噪声日志 | `packages/sandbox/test/k8s-executor.test.ts`（6 项 Mock K8s API 覆盖 PAX 超过 100 字节路径、独立 Pod 名防泄露 nonce、>64KB 噪声日志保尾、OOM 137、不可调度/ImagePullBackOff/503/日志失败全归类 `UNAVAILABLE`、Running 超时实删 Pod+ConfigMap、伪造拦截）+ `apps/web/test/security-dto.test.ts`（含 `MarkdownContent` 空标题与 XSS 防护）+ E2E 多用户并发双会话隔离测试；真实云端多副本 K8s 集群实跑冒烟待在目标集群验证 | **Partial** |

---

## 3. 诚实残余风险与补偿控制

| 残余风险 | 影响边界 | 补偿控制与演进条件 |
| :--- | :--- | :--- |
| **当前自动化套件均在本地 SQLite + Local Fallback / Mock K8s API 运行** | `sandbox.test.ts`、`k8s-executor.test.ts` 与 Playwright E2E 均使用本地 SQLite、Local Fallback 或 Mock K8s API，真实集群 K8s Pod 调度、Linux Docker 守护进程、Go 运行时及 PostgreSQL 迁移尚未在 CI 中实跑 | 正式上线前必须在目标云端 K8s 集群（含 `ais-sandbox` NetworkPolicy）与 PostgreSQL 实例上完成 [04-implementation-plan.md](./04-implementation-plan.md) §4.2 所列的实测门禁 |
| **同沙箱运行器主动篡改** | 每轮随机 `runNonce` 可阻止静态硬编码输出伪造，但候选人代码与运行器同容器时，理论上仍可主动读取或猴子补丁测试框架 | 面试官复核最终提交代码与 Diff 构成人工补偿；若面向无人值守高对抗笔试，再将结果判定移至宿主机独立进程 |
| **单实例重启中断在途 AI 流与字符级 Token 估算误差** | 存活进程内支持刷新及同页断线续接，但进程重启会丢失内存中的在途流式片段；调用前按字符数估算输入 Token 存在轻微误差，极端长上下文可能小幅波动 | 已落库代码与历史消息零丢失；重启自动执行 `recoverInterruptedSessionsOnce()`；单轮上限配合轮数上限双保险控制总成本 |
| **LLM 提示词注入无法 100% 消除** | `<untrusted_*>` 边界分隔、剔除中性行为信号与无工具权限显著降低注入风险，但不能数学消除 | 确定性测试结果、快照级证据门禁与面试官人工锁定决定共同把关 |
| **离线 HTML 内联脚本 CSP** | 为保持单文件离线标签切换，CSP 允许 `script-src 'unsafe-inline'`，XSS 防线依赖全量 `escapeHtml()` | 已纳入 `security-dto.test.ts` XSS 单测门禁，严禁模板直接插值未转义字符串 |

---

## 4. 审计结论
- **综合判定**：**PASS WITH DOCUMENTED PARTIAL CHECKS & RESIDUAL RISKS**
- 全部 P0/P1 设计不变量均已在源码落位并与 `01-prd.md`、`02-design.md` 保持一致；自动化单测与本地 E2E 已验证全部核心纯逻辑与端到端主链路，未在本地覆盖的并发反例、Docker/Go 实跑、断网交互及 PostgreSQL/并发基线均诚实标为 `Partial` 并完整同步至 [04-implementation-plan.md](./04-implementation-plan.md) §4.2。
