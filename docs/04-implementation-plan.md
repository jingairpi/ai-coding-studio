# Stage 4: Implementation Plan — AI Interview Studio

- **Repository**: `github/ai-interview-studio`
- **SDLC Stage**: Stage 4 (PRD -> Design -> Design Verification -> `Implementation Plan` -> Implementation -> Verification)
- **Prerequisites**: [01-prd.md](./01-prd.md), [02-design.md](./02-design.md), [03-design-verification.md](./03-design-verification.md)

---

## 1. Milestone Execution Roadmap

| Milestone | Scope | Key Deliverables | Verification Gate |
| :--- | :--- | :--- | :--- |
| **M1: Monorepo & Core Domain (`packages/shared`)** | Workspace scaffolding, strict TS config, domain schemas, state machine, rubric math, path sanitizer, unified diff utility. | `package.json`, `tsconfig.base.json`, `packages/shared/src/*`, `packages/shared/test/*` | `npm test -w @ais/shared` passes 100% (state machine, weighted scoring, path traversal rejection, diff stats). |
| **M2: Sandboxed Runner (`packages/sandbox`)** | Multi-language execution engine (Python, TS/JS, Go) supporting Docker Sandbox + Local Fallback with env stripping, process-group timeout, output caps, and zero-dep structured test runners. | `packages/sandbox/src/*`, `packages/sandbox/test/*` | `npm test -w @ais/sandbox` passes: Python pass/fail, TS pass/fail, timeout kill, env secret isolation, runner hijack immunity, Go availability detection / execution. |
| **M3: AI Layer & Evaluator (`packages/ai`)** | AES-256-GCM secret crypto, Vercel AI SDK multi-provider factory (`OPENAI`, `ANTHROPIC`, `GOOGLE`, `OPENAI_COMPATIBLE`, `MOCK`), zero-leakage Coding prompt builder, Hybrid Grounded Evaluator with evidence validation. | `packages/ai/src/*`, `packages/ai/test/*` | `npm test -w @ais/ai` passes: crypto roundtrip, zero hidden-test leakage in Coding prompt, Mock streaming chat, Evaluator JSON validation + deterministic weighted score calculation. |
| **M4: Database, Seed & Auth (`apps/web` backend core)** | Next.js App Router scaffold, portable Prisma schema (SQLite dev / PostgreSQL prod), WAL init, 3 rich multi-file seed problems (Python, TS, Go) + seed models + seed users, HMAC cookie RBAC, Candidate token binding, global SSE EventBus. | `apps/web/prisma/schema.prisma`, `apps/web/prisma/seed.ts`, `apps/web/src/lib/*` | `prisma db push` + `seed.ts` succeeds cleanly; auth & DTO sanitization tests pass. |
| **M5: Full REST + SSE API Layer** | All Auth, Admin (Models, Problems, Analytics), Interviewer (Sessions CRUD, Live SSE, Notes, Controls, Decision, Export), and Candidate (Join, Session, Stream, Start, Files, Run, Chat, Events, Submit + Async Evaluation) endpoints. | `apps/web/src/app/api/**` | Typecheck clean (`tsc --noEmit`), integration/API sanity checks pass. |
| **M6: High-Craft Frontend UI** | Staff Login, Candidate Workspace (Lobby -> Monaco multi-file IDE + Visible Test Console + AI Sidebar Chat w/ One-Click Apply & Undo + Live Follow-up banner -> Submitted), Interviewer Console (Sessions list + Live SSE monitor + Replay Timeline Scrubber + Notes/Controls + Grounded Eval & Override Decision + Export), Admin Dashboard (Analytics + Model Profiles + Problem & Rubric Builder). | `apps/web/src/app/**`, `apps/web/src/components/**` | `npm run build` succeeds with zero TypeScript or Next.js build errors. |
| **M7: Stage 6 Full Verification** | Complete Vitest unit/integration suite + Playwright Computer-Use E2E validation exercising Admin -> Interviewer -> Candidate -> Live Console -> Auto-Evaluation -> Decision -> Admin Analytics + Negative Security / RBAC / Binding tests. | `apps/web/e2e/*.spec.ts`, `docs/05-verification-report.md`, `README.md`, `.env.example` | All Vitest suites + all Playwright E2E specs green; verification report written; git commits clean. |

---

## 2. Detailed Repository File Tree (Target)

```text
github/ai-interview-studio/
├── .env.example
├── .gitignore
├── README.md
├── package.json
├── tsconfig.base.json
├── docs/
│   ├── 01-prd.md
│   ├── 02-design.md
│   ├── 03-design-verification.md
│   ├── 04-implementation-plan.md
│   └── 05-verification-report.md
├── packages/
│   ├── shared/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── types.ts             # Domain types & Zod schemas
│   │       ├── state-machine.ts     # Valid session transitions & guards
│   │       ├── scoring.ts           # Weighted rubric math & human-AI delta
│   │       ├── security.ts          # Path sanitization & DTO redaction helpers
│   │       └── diff.ts              # Line-level diff & snapshot stats
│   ├── sandbox/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── types.ts
│   │       ├── runners.ts           # Embedded zero-dep Python/TS/Go runners & parsers
│   │       └── executor.ts          # Docker + Local-Fallback sandbox engine
│   └── ai/
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── index.ts
│           ├── crypto.ts            # AES-256-GCM encryption + masking
│           ├── providers.ts         # Vercel AI SDK factory + Mock provider
│           ├── coding-assistant.ts  # Zero-leakage prompt builder & streaming helper
│           └── evaluator.ts         # Grounded Rubric LLM evaluator & schema repair
└── apps/
    └── web/
        ├── package.json
        ├── next.config.ts
        ├── tsconfig.json
        ├── postcss.config.mjs
        ├── playwright.config.ts
        ├── prisma/
        │   ├── schema.prisma
        │   └── seed.ts
        ├── e2e/
        │   └── full-interview-loop.spec.ts
        └── src/
            ├── lib/
            │   ├── prisma.ts        # Global singleton + SQLite WAL setup
            │   ├── auth.ts          # scrypt + HMAC staff & candidate cookies
            │   ├── event-bus.ts     # Global SSE bus + atomic appendTimelineEvent
            │   ├── session-service.ts # DTO sanitizer, timeout check, evaluation runner
            │   └── export.ts        # JSON / Markdown Artifacts packet generator
            ├── components/
            │   ├── StaffShell.tsx
            │   ├── CodeEditor.tsx   # Dynamic Monaco Editor wrapper
            │   ├── CandidateWorkspace.tsx
            │   ├── InterviewerSessionView.tsx
            │   ├── AdminAnalyticsView.tsx
            │   ├── AdminModelsView.tsx
            │   └── AdminProblemsView.tsx
            └── app/
                ├── layout.tsx
                ├── globals.css
                ├── page.tsx
                ├── login/page.tsx
                ├── i/[token]/page.tsx
                ├── interviewer/page.tsx
                ├── interviewer/sessions/[id]/page.tsx
                ├── admin/page.tsx
                ├── admin/models/page.tsx
                ├── admin/problems/page.tsx
                └── api/...
```

---

## 3. Environment & Toolchain Notes
- **Local Toolchain**: Node v26.15.1, npm 11.21.3, Python 3.15.3, Docker 29.10.2.
- If `go` is absent locally, we may optionally install `go` via Homebrew (`brew install go`) if helpful for full local-fallback Go execution verification, while ensuring `packages/sandbox` gracefully handles environments without Go or Docker.
- Playwright Chromium will be installed for real headless browser Computer-Use E2E testing in Stage 6.

---

## 4. Iteration / Backtracking Triggers
During Stage 5 (Implementation) and Stage 6 (Verification), if any of the following occurs, pause and backtrack:
- **Prisma / SQLite portability conflict** -> Update `docs/02-design.md` schema section before altering models.
- **Sandbox security or timeout failure** -> Update `docs/03-design-verification.md` & `packages/sandbox` before continuing.
- **Playwright E2E failure or UX dead-end** -> Fix root cause in Implementation/Design and re-run full Vitest + Playwright suite until 100% green.
