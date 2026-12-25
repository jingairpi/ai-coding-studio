# 实施计划（Implementation Plan）

- **上游文档**：[01-prd.md](./01-prd.md)、[02-design.md](./02-design.md)、[03-design-verification.md](./03-design-verification.md)

---

## 1. 模块架构与核心交付

| 模块 | 职责与核心能力 | 质量门禁 |
| :--- | :--- | :--- |
| **`packages/shared`** | Zod 领域模型、状态机（含评估中恢复与决策锁定）、确定性加权 Rubric 计分、路径/单测过滤/品牌校验、行级 Hunk Diff 与局部回滚 | `npm test -w @ais/shared` |
| **`packages/sandbox`** | Docker Fail-Closed 强隔离 + 本地开发降级调度器、每轮随机 Nonce 抗伪造标记、Python/TypeScript/Go 精准单用例过滤、进程组超时强杀与输出截断 | `npm test -w @ais/sandbox` |
| **`packages/ai`** | AES-256-GCM 凭据加密、多 Provider 工厂、流式编码助手（多文件上下文/Plan Mode/上下文窗口 70% 自动压缩/诊断密钥脱敏）、防注入 Rubric 评估器与证据存在性核验 | `npm test -w @ais/ai` |
| **`apps/web` 后端** | SQLite/PostgreSQL 可移植 Prisma Schema（含 `evaluationEpoch` 与 `consentAcceptedAt`）、单事务 `appendTimelineEvent`、易失在线态推送、单会话单在途 AI 回合互斥、`REVEAL_PHASE` 非覆盖保护、`RESET_CANDIDATE_BINDING` 即时断连、对象级会话权限、带 CSP 离线品牌 HTML 导出器 | `npm run typecheck && npm test -w @ais/web` |
| **`apps/web` 前端** | 组织品牌零闪烁主题与定制页、管理员模型/题库/分析工作台、候选人 Monaco 多文件 IDE（原生撤销 + 内联 Hunk Diff + 流式重连 + Plan Mode + 单用例运行 + 命令面板）、面试官实时控制台（在线状态 + 跟随切换 + 阶段揭示 + 结束/恢复 + 评估与决策工作台） | `npm run build && npm run test:e2e` |

---

## 2. 端到端验证门禁
每次架构或代码变更必须全部通过以下验证后方可收口：
1. `npm run typecheck`（全包 0 类型错误）
2. `npm test`（`@ais/shared`、`@ais/sandbox`、`@ais/ai`、`@ais/web` 全部 Vitest 单元测试通过）
3. `npm run build`（Next.js 生产构建通过）
4. `npm run test:e2e`（Playwright 多角色 Computer-Use 端到端闭环通过）
5. 若在实现或验证中暴露新的设计或需求缺口，先回退更新 [01-prd.md](./01-prd.md) / [02-design.md](./02-design.md) / [03-design-verification.md](./03-design-verification.md) 再推进实现。
