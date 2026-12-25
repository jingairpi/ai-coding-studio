# AI Interview Studio

A full-stack, first-principles **AI Coding Interview Platform** built as a TypeScript monorepo (`Next.js App Router`, `Prisma`, `Monaco Editor`, `Vercel AI SDK`, `Docker / Local Sandbox`, `Vitest`, `Playwright`).

---

## End-to-End Multi-Role Demo (~1 min)

Recorded via Playwright Computer-Use across **Admin**, **Interviewer**, and **Candidate** roles solving a multi-file Neocloud incident (**GPU Node Health & Remediation Controller — Python**, 6 files, INC-401..INC-404 + Hidden Phase 2 Reveal):

![AI Interview Studio — Multi-Role Walkthrough](./docs/demo/ai-interview-studio-demo.gif)

> **High-Definition Video (1280×760, 24 fps)**: [docs/demo/ai-interview-studio-demo.mp4](./docs/demo/ai-interview-studio-demo.mp4)

| Role | Demonstrated Workflow |
| :--- | :--- |
| **Admin** | Configure custom organization branding (logo & color palette), manage multiple team accounts (`/admin/users`), configure multi-provider AI models (`Ollama Qwen2.5-Coder 14B`, OpenAI, Anthropic, Gemini, Mock), and author multi-file Neocloud problems with weighted Rubrics (`Python`, `TypeScript`, `Go`). |
| **Interviewer** | Create a session for *Ada Lovelace* (`GPU Node Health & Remediation Controller`), monitor real-time presence & **Follow Candidate** view via SSE, reveal hidden **Phase 2** files on demand, send follow-ups, and record private timestamped notes. |
| **Candidate** | Accept Lobby consent -> read rich Markdown problem brief in resizable IDE split panes -> run visible tests (`FAILED`) & single-test filter -> open `⌘K` Command Palette & toggle **Plan Mode** -> stream contextual AI responses -> review **Inline Hunk Diffs (`Keep` / `Undo`)** -> pass all visible tests (`3/3`) -> receive live Phase 2 brief -> confirm in Submit modal & submit. |
| **Interviewer + Admin** | Inspect grounded auto-evaluation (`Hidden Tests: 4/4`, **clickable evidence deep-link jumps** straight to frozen code lines, **Recommended Debrief Questions**), calibrate override with rationale & lock `STRONG_HIRE`, export offline branded **`viewer.html`** / MD / JSON packets, and verify updated Admin Analytics. |

---

## Key Capabilities
- **Multi-User Team & Concurrent Multi-Session Support (`/admin/users`)**: Create and manage multiple `ADMIN` and `INTERVIEWER` accounts with strict object-level session isolation; multiple interviewers and candidates can run independent sessions concurrently across local or multi-replica Kubernetes deployments without cross-session interference.
- **Configurable Branding & Logo (`/admin/branding`)**: Customize application name, tagline, custom logo (URL or PNG/JPEG/WebP upload), and color palette (curated presets + hex pickers), applied live across Login, Staff Console, Candidate Lobby & IDE Workspace, and exported offline `viewer.html` review packets.
- **Configurable Coding & Evaluator AI Models (`/admin/models`)**: Supports OpenAI, Anthropic, Google Gemini, OpenAI-compatible endpoints (including local **Ollama**), and a deterministic `MOCK` provider. API keys are encrypted at rest (AES-256-GCM) and never returned raw; upstream provider errors are surfaced only to interviewers while candidates see a calm fallback notice.
- **Resizable IDE, Rich Markdown Brief, Streaming AI & Inline Hunk Diff Review**: Draggable split panes (problem/files, editor, bottom test drawer, AI sidebar) with panel collapse toggles, XSS-safe Markdown problem rendering, submit confirmation modal preventing accidental hand-in, real-time SSE streaming with reconnect replay, **Plan Mode**, `executeEdits()` preserving native `Ctrl/Cmd+Z` undo, and Monaco **Inline Hunk Diff Review (`Keep` / `Undo`)**.
- **Multi-Mode Sandbox (Kubernetes Ephemeral Pods / Docker / Local Fallback)**: Supports **Python**, **TypeScript/JavaScript**, and **Go** via native **Kubernetes ephemeral Pods** (`SANDBOX_MODE=k8s` inside a deny-all `NetworkPolicy` `ais-sandbox` namespace — zero `docker.sock` mount), hardened **Docker containers** (Fail-Closed by default in production; enforced across all environments via `SANDBOX_REQUIRE_ISOLATION=true` or `SANDBOX_REQUIRE_DOCKER=true`), and a local-fallback runner for non-production local development and demos. Includes exact single-test execution (zero-match returns explicit error) and Visible vs. Hidden test isolation.
- **Progressive Hidden Phase Reveal & Live Presence**: Withhold follow-up phase briefs/files until the interviewer clicks **Reveal Phase** (without overwriting candidate-edited files); monitor **Candidate Online/Offline** presence, **Follow Candidate** active file view, **End / Resume Interview**, **Reset Binding**, and `⌘K` Command Palette across workspaces.
- **Grounded Evaluation, Clickable Evidence Jumps & Offline `viewer.html` Export**: Deterministic metrics + frozen-snapshot evidence-cited Rubric scoring (clicking `file:...` / `run:...` / `chat:...` badges jumps directly to the highlighted frozen code line, run, or chat message!) + **Recommended Debrief Questions**, interviewer score overrides with rationale and Human-AI delta tracking (plus manual scoring fallback when evaluation fails), and one-click export to offline **HTML (`viewer.html`)**, **Markdown**, or **JSON**.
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

> **Cloud Kubernetes & Docker Compose Deployment**: The repository ships with [Dockerfile](./Dockerfile), [docker-compose.yml](./docker-compose.yml), [scripts/prisma-prepare.mjs](./scripts/prisma-prepare.mjs), and full multi-replica Kubernetes manifests under [deploy/k8s/](./deploy/k8s/) (including `ais-sandbox` Deny-All `NetworkPolicy`, least-privilege RBAC, `/api/health` readiness/liveness probes, `HPA`, and sticky-session `Ingress`). See [deploy/README.md](./deploy/README.md) and [docs/04-implementation-plan.md](./docs/04-implementation-plan.md) for PostgreSQL migration and cluster rollout steps.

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
