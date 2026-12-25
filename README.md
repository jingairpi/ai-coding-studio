# AI Interview Studio

A full-stack, first-principles **AI Coding Interview Platform** built as a TypeScript monorepo (`Next.js App Router`, `Prisma`, `Monaco Editor`, `Vercel AI SDK`, `Docker / Local Sandbox`, `Vitest`, `Playwright`).

---

## End-to-End Multi-Role Demo (~1 min)

Recorded via Playwright Computer-Use across **Admin**, **Interviewer**, and **Candidate** roles solving a multi-file Neocloud incident (**GPU Node Health & Remediation Controller — Python**, 6 files, INC-401..INC-404 + Hidden Phase 2 Reveal):

![AI Interview Studio — Multi-Role Walkthrough](./docs/demo/ai-interview-studio-demo.gif)

> **High-Definition Video (1280×760, 24 fps)**: [docs/demo/ai-interview-studio-demo.mp4](./docs/demo/ai-interview-studio-demo.mp4)

| Role | Demonstrated Workflow |
| :--- | :--- |
| **Admin** | Configure custom organization branding (logo & color palette), multi-provider AI models (`Ollama Qwen2.5-Coder 14B`, OpenAI, Anthropic, Gemini, Mock), and multi-file Neocloud problems with weighted Rubrics (`Python`, `TypeScript`, `Go`). |
| **Interviewer** | Create a session for *Ada Lovelace* (`GPU Node Health & Remediation Controller`), monitor real-time presence & **Follow Candidate** view via SSE, reveal hidden **Phase 2** files on demand, send follow-ups, and record private timestamped notes. |
| **Candidate** | Accept Lobby consent -> run visible tests (`FAILED`) & single-test filter -> open `⌘K` Command Palette & toggle **Plan Mode** -> stream contextual AI responses -> review **Inline Hunk Diffs (`Keep` / `Undo`)** -> pass all visible tests (`3/3`) -> receive live Phase 2 brief & submit. |
| **Interviewer + Admin** | Inspect grounded auto-evaluation (`Hidden Tests: 4/4`, above-the-fold Rubric evidence citations, **Recommended Debrief Questions**), calibrate override & lock `STRONG_HIRE`, export offline branded **`viewer.html`** / MD / JSON packets, and verify updated Admin Analytics. |

---

## Key Capabilities
- **Configurable Branding & Logo (`/admin/branding`)**: Customize application name, tagline, custom logo (URL or PNG/JPEG/WebP upload), and color palette (curated presets + hex pickers), applied live across Login, Staff Console, Candidate Lobby & IDE Workspace, and exported offline `viewer.html` review packets.
- **Configurable Coding & Evaluator AI Models (`/admin/models`)**: Supports OpenAI, Anthropic, Google Gemini, OpenAI-compatible endpoints (including local **Ollama**), and a deterministic `MOCK` provider. API keys are encrypted at rest (AES-256-GCM) and never returned raw; upstream provider errors are surfaced only to interviewers while candidates see a calm fallback notice.
- **Streaming AI Assistant, Plan Mode & Inline Hunk Diff Review**: Real-time SSE streaming with reconnect replay, multi-file workspace tree + `assistantContext`, automatic conversation compaction, **Plan Mode**, clickable file links, `executeEdits()` preserving native `Ctrl/Cmd+Z` undo, and Monaco **Inline Hunk Diff Review (`Keep` / `Undo`)** feeding directly into evaluation metrics.
- **Multi-Language Sandbox & Single-Test Execution**: Supports **Python**, **TypeScript/JavaScript**, and **Go** in hardened Docker containers (Fail-Closed by default in production; strictly enforced across all environments when `SANDBOX_REQUIRE_DOCKER=true`), plus a local-fallback runner for non-production local development, E2E harnesses, and demos (without container-level isolation). Includes exact single-test execution (zero-match returns explicit error) and Visible vs. Hidden test isolation.
- **Progressive Hidden Phase Reveal & Live Presence**: Withhold follow-up phase briefs/files until the interviewer clicks **Reveal Phase** (without overwriting candidate-edited files); monitor **Candidate Online/Offline** presence, **Follow Candidate** active file view, **End / Resume Interview**, and `⌘K` Command Palette across workspaces.
- **Grounded Evaluation, Debrief Questions & Offline `viewer.html` Export**: Deterministic metrics + frozen-snapshot evidence-cited Rubric scoring (with phase-scoped fairness renormalization and explicit `insufficientEvidence` handling) + **Recommended Debrief Questions**, interviewer score overrides with Human-AI delta tracking (plus manual scoring fallback when evaluation fails), and one-click export to offline **HTML (`viewer.html`)**, **Markdown**, or **JSON** (uploaded logos embed as self-contained Data URIs; remote URLs gracefully fall back to the organization monogram offline).
- **Exercise-as-Code & Developer Agent Skills**: Author exercises in Git under `exercises/<slug>/` (including optional `hiddenTestPhases`) and sync via `npm run exercises:sync`; includes optional offline developer skills `.claude/skills/create-exercise` and `.claude/skills/evaluate-candidate` (separate from the platform's runtime evaluation pipeline).

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure local development environment (SQLite default; verified locally on SQLite)
cp .env.example apps/web/.env

# 3. Local development DB setup: push schema, seed defaults (including local Ollama profile & Neocloud problems), and optionally sync exercises/
npm run db:push
npm run db:seed
npm run exercises:sync

# 4. Run development server (http://localhost:3100)
npm run dev
```

> **Production PostgreSQL Note**: The repository ships with SQLite configured for local development (`apps/web/prisma/schema.prisma`) and does not pre-generate a `prisma/migrations` directory. For PostgreSQL deployment, switch `provider = "postgresql"` in `apps/web/prisma/schema.prisma`, generate the initial versioned migration against a **dev/staging** Postgres instance via `npx prisma migrate dev --name init` (commit the generated migrations), apply migrations to **production** Postgres via `npx prisma migrate deploy`, and run verification tests against Postgres + Linux Docker before launch (see [docs/04-implementation-plan.md](./docs/04-implementation-plan.md)).

### Seeded Local Development Credentials (Dev Only — Never Use in Production)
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

## Documentation
- [Product Requirements (PRD)](./docs/01-prd.md)
- [System & Architecture Design](./docs/02-design.md)
- [Design Verification & Security Audit](./docs/03-design-verification.md)
- [Implementation Plan](./docs/04-implementation-plan.md)
- [Verification Report](./docs/05-verification-report.md)
- [Neocloud Interview Guide](./docs/neocloud-interview-guide.md)
