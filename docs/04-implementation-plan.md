# Implementation Plan — AI Interview Studio

- **Repository**: `github/ai-interview-studio`
- **Prerequisites**: [01-prd.md](./01-prd.md), [02-design.md](./02-design.md), [03-design-verification.md](./03-design-verification.md)

---

## 1. Architecture Modules & Deliverables

| Module | Responsibilities | Verification Gate |
| :--- | :--- | :--- |
| **`packages/shared`** | Domain schemas (`BrandConfig`, `HiddenPhase`, `DeterministicMetrics` with hunk counts, `AiEvaluationOutput` with `openQuestionsForDebrief`), state machine (including End/Resume transitions), deterministic weighted Rubric scoring, path/filter/branding validators, line-level Hunk Diff & revert engine (`line-diff.ts`). | `npm test -w @ais/shared` |
| **`packages/sandbox`** | Hardened Docker + Local-Fallback runners for Python, TypeScript/JS, and Go with sanitized single-test filtering (`testNameFilter`), env secret stripping, process-group `SIGKILL` timeouts, and structured JSON test output parsing. | `npm test -w @ais/sandbox` |
| **`packages/ai`** | AES-256-GCM key crypto, Vercel AI SDK multi-provider factory (`OPENAI`, `ANTHROPIC`, `GOOGLE`, `OPENAI_COMPATIBLE`, `MOCK`), streaming Coding Assistant (`streamCodingAssistant`) with multi-file tree, `assistantContext`, Plan Mode, terminal-output detection, auto-compaction, Loopback Router Proxy, and grounded Rubric Evaluator with debrief questions. | `npm test -w @ais/ai` |
| **`apps/web` Backend** | Portable Prisma schema (SQLite dev / PostgreSQL prod) + Neocloud multi-file seed with hidden Phase 2 files & local Ollama profile; RBAC & candidate cookie binding; global SSE EventBus & streaming turn replay store; Branding, Admin, Interviewer Console, Candidate Workspace, and JSON/MD/HTML Export APIs. | `npm run typecheck && npm run test -w @ais/web` |
| **`apps/web` Frontend** | Brand-themed Shell & Login, Admin Studio (Analytics, Models, Problems & Rubrics, Branding & Logo Customizer), Candidate Workspace (Monaco `executeEdits`, inline Hunk Diff Keep/Undo, streaming AI Chat + Plan Mode + clickable file links, per-test Run buttons, `Cmd+K` Command Palette), Interviewer Console (Online presence, Follow switch, Phase Reveal, End/Resume, above-the-fold Evaluation & Decision workstation). | `npm run build && npm run test:e2e` |

---

## 2. Verification & Iteration Policy
- Every code change must pass `npm run typecheck`, `npm run build`, all Vitest suites across all workspaces (`npm test`), and Playwright multi-role Computer-Use E2E tests (`npm run test:e2e`).
- Any schema, security, or UX defect discovered during implementation or testing is backtracked into [02-design.md](./02-design.md) and [03-design-verification.md](./03-design-verification.md) before closing.
