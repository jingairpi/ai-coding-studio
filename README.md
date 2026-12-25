# AI Interview Studio

A full-stack, first-principles **AI Coding Interview Platform** built as a TypeScript monorepo (`Next.js App Router`, `Prisma`, `Monaco Editor`, `Vercel AI SDK`, `Docker / Local Sandbox`, `Vitest`, `Playwright`).

---

## End-to-End Multi-Role Demo (~1 min)

Recorded via Playwright Computer-Use across **Admin**, **Interviewer**, and **Candidate** roles solving a multi-file Neocloud incident (**GPU Node Health & Remediation Controller — Python**, 6 files, INC-401..INC-404 + Phase 2 Follow-Up):

![AI Interview Studio — Multi-Role Walkthrough](./docs/demo/ai-interview-studio-demo.gif)

> **High-Definition Video (1280×760, 24 fps, 57s)**: [docs/demo/ai-interview-studio-demo.mp4](./docs/demo/ai-interview-studio-demo.mp4)

| Timestamp | Role | What's Shown |
| :--- | :--- | :--- |
| `00:00 – 00:08` | **Admin** | Login, inspect configurable AI Models (`Ollama Qwen2.5-Coder 14B`, OpenAI, Anthropic, Gemini, Mock) and multi-file Problem Bank + weighted Rubrics (`Python`, `TypeScript`, `Go`). |
| `00:08 – 00:15` | **Interviewer** | Create a new interview session for *Ada Lovelace* (`GPU Node Health & Remediation Controller`) and open the Live SSE Console with a one-time candidate invite link. |
| `00:15 – 00:31` | **Candidate** | Accept Lobby recording/budget notice -> run visible tests on starter code (`FAILED 1/3`) -> collaborate with contextual AI Sidebar across `policy.py`, `state_store.py`, `blast_radius.py`, and `controller.py` using **One-Click Apply** -> re-run tests (`PASSED 3/3`). |
| `00:31 – 00:39` | **Interviewer** | Live Console streams code, AI transcript (`4 Turns`, `Applied ×1`), and test runs -> sends live **Phase 2 Follow-Up** requirement -> records private timestamped note alongside full 38-event Audit Timeline. |
| `00:39 – 00:43` | **Candidate** | Receives live Phase 2 Follow-Up banner via SSE -> submits final workspace (`EVALUATING`). |
| `00:43 – 00:50` | **Interviewer** | Reviews grounded automated evaluation (`Hidden Tests: 4/4`, `Visible Tests: 3/3`, `AI Weighted Score: 100/100`), calibrates rubric override, submits final `STRONG_HIRE` decision (`DECIDED`), with MD/JSON artifact export. |
| `00:50 – 00:57` | **Admin** | Organization Analytics Dashboard updates with completion rate, hire rate, problem hidden-test pass %, AI token cost, and interviewer calibration. |

---

## Key Capabilities
- **Configurable Coding & Evaluator AI Models**: Manage OpenAI, Anthropic, Google Gemini, OpenAI-compatible endpoints (including local **Ollama**), or the built-in deterministic `MOCK` provider. API keys are encrypted at rest (AES-256-GCM) and never returned raw.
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

# 3. Push schema & seed default users, models (including local Ollama), and Neocloud problems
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
- [Neocloud Interview Guide](./docs/neocloud-interview-guide.md)
