# AI Interview Studio

A full-stack, first-principles **AI Coding Interview Platform** built as a TypeScript monorepo (`Next.js App Router`, `Prisma`, `Monaco Editor`, `Vercel AI SDK`, `Kubernetes / Docker / Local Sandbox`, `Vitest`, `Playwright`).

---

## End-to-End Multi-Role Demo (~1 min)

Recorded via Playwright Computer-Use across **Admin**, **Interviewer**, and **Candidate** roles using a sample multi-file backend/infrastructure exercise (**GPU Node Health & Remediation Controller — Python**, 6 files + Dynamic Phase 2 Reveal):

![AI Interview Studio — Multi-Role Walkthrough](./docs/demo/ai-interview-studio-demo.gif)

> **High-Definition Video (1280x760, 24 fps)**: [docs/demo/ai-interview-studio-demo.mp4](./docs/demo/ai-interview-studio-demo.mp4)

| Role | Demonstrated Workflow |
| :--- | :--- |
| **Admin** | Configure custom organization branding (logo & color palette), manage multiple team accounts (`/admin/users`), configure multi-provider AI models (`Ollama Qwen2.5-Coder 14B`, OpenAI, Anthropic, Gemini, Mock), and manage standardized multi-file exercises & reusable rubric templates (`Python`, `TypeScript`, `Go`) via UI, JSON import/export, or Git sync. |
| **Interviewer** | Create a session for *Ada Lovelace* (`GPU Node Health & Remediation Controller`), monitor real-time presence & **Follow Candidate** view via SSE, reveal hidden **Phase 2** requirements on demand, send follow-ups, and record private timestamped notes. |
| **Candidate** | Accept Lobby consent -> read rich Markdown problem brief in resizable IDE split panes -> run visible tests (`FAILED`) -> stream contextual AI responses -> review **Inline Hunk Diffs (`Keep` / `Undo`)** -> implement multi-file fixes and pass visible tests (`3/3`) -> receive live Phase 2 brief -> confirm in Submit modal & submit. |
| **Interviewer + Admin** | Inspect grounded auto-evaluation (`Hidden Tests: 7/7` including Phase 2, **clickable evidence deep-link jumps** straight to frozen code lines, **Recommended Debrief Questions**), calibrate override with rationale & lock `STRONG_HIRE`, export offline branded **`viewer.html`** / MD / JSON packets, and verify updated Admin Analytics. |

---

## Key Capabilities
- **Standardized Exercise Packages & Reusable Rubric Templates**: Author, validate, and inject coding problems cleanly through one canonical `ExercisePackage` schema — via **Git folders (`exercises/<slug>/` + `exercises/_rubrics/*.json`)**, **Admin JSON Import/Export (with dry-run validation preview)**, or the **Admin Problem & Rubric Builder**. Run `npm run exercises:validate` (verifies starter code fails visible tests and reference solutions pass visible + hidden tests) and pure-Node idempotent `npm run exercises:sync` (skips unchanged exercises without spurious version bumps).
- **Multi-User Team & Concurrent Multi-Session Support (`/admin/users`)**: Create and manage multiple `ADMIN` and `INTERVIEWER` accounts with strict object-level session isolation; multiple interviewers and candidates can run independent sessions concurrently across local or multi-replica Kubernetes deployments without cross-session interference.
- **Configurable Branding & Logo (`/admin/branding`)**: Customize application name, tagline, custom logo (URL or PNG/JPEG/WebP upload), and color palette (curated presets + hex pickers), applied live across Login, Staff Console, Candidate Lobby & IDE Workspace, and exported offline `viewer.html` review packets.
- **Configurable Coding & Evaluator AI Models (`/admin/models`)**: Supports OpenAI, Anthropic, Google Gemini, OpenAI-compatible endpoints (including local **Ollama**), and a deterministic `MOCK` provider (blocked as evaluator in strict production unless explicitly opted in). API keys are encrypted at rest (AES-256-GCM) and never returned raw; upstream provider errors are surfaced only to interviewers while candidates see a calm fallback notice.
- **Resizable IDE, Rich Markdown Brief, Streaming AI & Inline Hunk Diff Review**: Draggable split panes (problem/files, editor, bottom test drawer, AI sidebar) with panel collapse toggles, XSS-safe Markdown problem rendering, read-only visible test inspection, submit confirmation modal preventing accidental hand-in, real-time SSE streaming with reconnect replay, **Plan Mode**, `executeEdits()` preserving native `Ctrl/Cmd+Z` undo, and Monaco **Inline Hunk Diff Review (`Keep` / `Undo`)**.
- **Multi-Mode Sandbox (Kubernetes Ephemeral Pods / Docker / Local Fallback)**: Supports **Python** (`python3 -I` isolated stdlib), **TypeScript/JavaScript**, and **Go** via native **Kubernetes ephemeral Pods** (`SANDBOX_MODE=k8s` inside a deny-all `NetworkPolicy` `ais-sandbox` namespace — zero `docker.sock` mount), hardened **Docker containers** (Fail-Closed by default in production; enforced across all environments via `SANDBOX_REQUIRE_ISOLATION=true` or `SANDBOX_REQUIRE_DOCKER=true`), and a local-fallback runner for non-production local development. Executes only manifest-listed official test files (blocking candidate-added test files) with exact single-test filtering (qualified by file/package for TypeScript/Go) and Visible vs. Hidden isolation.
- **Progressive Hidden Phase Reveal & Live Presence**: Withhold follow-up phase briefs/files until the interviewer clicks **Reveal Phase** (without overwriting candidate-edited files); monitor **Candidate Online/Offline** presence, **Follow Candidate** active file view, **End / Resume Interview**, **Reset Binding**, and `⌘K` Command Palette across workspaces.
- **Grounded Evaluation, Clickable Evidence Jumps & Offline `viewer.html` Export**: Deterministic metrics (frozen to the `SUBMIT` snapshot boundary, persisting both `VISIBLE_EVAL` and `HIDDEN_EVAL` runs) + evidence-cited Rubric scoring (clicking `file:...` / `run:...` / `chat:...` badges jumps directly to the highlighted frozen code line, run, or chat message!) + **Recommended Debrief Questions**, interviewer score overrides with rationale and Human-AI delta tracking (plus manual scoring fallback when evaluation fails), and one-click export to offline **HTML (`viewer.html`)**, **Markdown**, or **JSON**.

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure local development environment (SQLite default; verified locally on SQLite)
cp .env.example apps/web/.env

# 3. Local development DB setup: push schema, seed defaults & sample exercises from exercises/
npm run db:push
npm run db:seed

# 4. Validate all exercises against their reference solutions & sync catalog idempotently
npm run exercises:validate
npm run exercises:sync

# 5. Run development server (http://localhost:3100)
npm run dev
```

> **Cloud Kubernetes & Docker Compose Deployment**: The repository ships with [Dockerfile](./Dockerfile), [docker-compose.yml](./docker-compose.yml), [scripts/prisma-prepare.mjs](./scripts/prisma-prepare.mjs), [scripts/sync-exercises.ts](./scripts/sync-exercises.ts) (bundled via `esbuild` into `scripts/sync-exercises.mjs` inside production containers), and full multi-replica Kubernetes manifests under [deploy/k8s/](./deploy/k8s/) (including `ais-sandbox` Deny-All `NetworkPolicy`, least-privilege RBAC, `/api/health` readiness/liveness probes, `HPA`, and sticky-session `Ingress`). See [deploy/README.md](./deploy/README.md) and [docs/04-implementation-plan.md](./docs/04-implementation-plan.md) for PostgreSQL migration and cluster rollout steps.

### Seeded Local Development Credentials (Dev Only — Hidden & Blocked in Strict Production)
- **Admin**: `admin@studio.local` / `admin123!`
- **Interviewer**: `interviewer@studio.local` / `interviewer123!`

## Testing & Verification

```bash
# Unit & adversarial tests across all packages (shared, sandbox, ai, web)
npm test

# Exercise catalog schema & sandbox validation (Python, TypeScript, Go)
npm run exercises:validate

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
- [Deployment Guide](./deploy/README.md)
