# AI Interview Studio

A full-stack, first-principles **AI Coding Interview Platform** built as a TypeScript monorepo (`Next.js App Router`, `Prisma`, `Monaco Editor`, `Vercel AI SDK`, `Docker / Local Sandbox`, `Vitest`, `Playwright`).

## Key Capabilities
- **Configurable Coding & Evaluator AI Models**: Manage OpenAI, Anthropic, Google Gemini, OpenAI-compatible endpoints, or the built-in deterministic `MOCK` provider. API keys are encrypted at rest (AES-256-GCM) and never returned raw.
- **Multi-Language Problem Bank & Weighted Rubrics**: Supports **Python**, **TypeScript/JavaScript**, and **Go** multi-file starter repos, strict **Visible vs. Hidden** test separation, and versioned Rubrics frozen per session.
- **Candidate IDE Workspace (`/i/[token]`)**: One-time browser-bound invite link, Lobby rules/consent notice, Monaco Editor with auto-save, isolated test runner, contextual **AI Sidebar Chat** with **One-Click Apply + Undo**, and live SSE delivery of interviewer follow-ups and timer extensions.
- **Persistent Interview Artifacts & Replay**: Persists workspace snapshots with diffs, full AI prompt/response/apply logs, visible & hidden execution runs, neutral integrity signals, and a chronological event timeline—exportable as JSON or Markdown packets.
- **Hybrid Automated Evaluation + Human Decision**: Combines deterministic metrics (hidden/visible pass rates, AI applies vs. post-apply edits, token/cost stats) with Rubric-driven LLM grading citing concrete evidence (`run:<id>`, `chat:<id>`, `file:<path>`), plus interviewer score overrides, Human-AI delta tracking, and final hiring decision.
- **Interviewer Console & Admin Analytics**: Real-time SSE live tracking, private timestamped notes, replay scrubber, plus org-wide hire rates, problem difficulty calibration, AI spend governance, and human-AI score alignment.

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure environment (SQLite default; see prisma/schema.prisma for PostgreSQL)
cp .env.example apps/web/.env

# 3. Push schema & seed default users, models, and 3 multi-language problems
npm run db:push
npm run db:seed

# 4. Run development server (http://localhost:3100)
npm run dev
```

### Seeded Local Dev Credentials
- **Admin**: `admin@studio.local` / `admin123!`
- **Interviewer**: `interviewer@studio.local` / `interviewer123!`

## Testing & Verification

```bash
# Unit & integration tests across all packages (shared, sandbox, ai, web)
npm test

# Typecheck & production build
npm run typecheck
npm run build

# End-to-End Playwright Computer-Use validation
npm run test:e2e
```

## Documentation (SDLC Artifacts)
- [Stage 1: PRD](./docs/01-prd.md)
- [Stage 2: Architecture Design](./docs/02-design.md)
- [Stage 3: Design Verification](./docs/03-design-verification.md)
- [Stage 4: Implementation Plan](./docs/04-implementation-plan.md)
- [Stage 6: Verification Report](./docs/05-verification-report.md)
