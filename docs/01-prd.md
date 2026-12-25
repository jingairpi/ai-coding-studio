# Stage 1: Product Requirements Document (PRD) — AI Interview Studio

- **Repository**: `github/ai-interview-studio`
- **Version**: v1.0 (MVP)
- **Status**: Draft — Pending Stakeholder Confirmation
- **SDLC Stage**: Stage 1 (`PRD` -> Design -> Design Verification -> Implementation Plan -> Implementation -> Verification)

---

## 1. Executive Summary & First-Principles Framing

### 1.1 Problem Statement
Traditional coding interview platforms assume candidates write code in isolation without AI. In modern software engineering, engineers routinely collaborate with AI assistants to understand codebases, generate implementations, write tests, and debug failures. Banning AI measures memorization rather than real-world engineering effectiveness; allowing unconstrained AI without instrumentation destroys evaluation signal.

### 1.2 First-Principles Product Thesis
An **AI Coding Interview Platform** must maximize **engineering signal-to-noise ratio** under four axioms:
1. **Realism**: Multi-file codebases with real test runners (Python, TypeScript/JavaScript, Go) and an embedded AI assistant, rather than single-file algorithmic trivia.
2. **Observability (Process + Outcome)**: Final code alone cannot distinguish a strong engineer who directs and critically reviews AI output from a weak candidate who blindly pastes answers. Every code snapshot, AI prompt, code-block application, and test run must be persisted as a replayable timeline.
3. **Controlled Fairness & Security**: Candidate code executes in an isolated sandbox; hidden evaluation tests and model API keys are never exposed to the candidate or the coding AI; token/turn budgets and AI policies are configurable per problem.
4. **Human-in-the-Loop Grounded Judgment**: Post-interview automation combines deterministic signals (test results, process metrics) with Rubric-driven LLM evaluation that cites concrete evidence—supporting, never replacing, the interviewer's qualitative notes, manual overrides, and final hiring decision.

---

## 2. Target Users & Role-Based Access Control (RBAC)

| Role | Primary Responsibilities | Access Boundaries (Strict) |
| :--- | :--- | :--- |
| **Admin** | Manage LLM model configs, author/version problems & rubrics, manage users, inspect org-wide analytics & calibration stats. | Full platform access; API keys write-only/masked in UI after save. |
| **Interviewer** | Create/schedule sessions, share candidate invite links, monitor live interviews in Interviewer Console, record timestamped private notes, review replay & AI evaluation, override rubric scores, submit final decision, export artifacts. | Cannot see raw encrypted API secrets; cannot modify other orgs' global model secrets; can view hidden tests, rubrics, and all artifacts for accessible sessions. |
| **Candidate** | Access assigned session via one-time/scoped invite token, accept rules in Lobby, edit workspace files, use configured AI sidebar chat, run visible tests, submit solution. | **Strictly blocked** from hidden tests, rubrics, interviewer notes, AI evaluation reports, other candidates' sessions, and admin/interviewer APIs. |

---

## 3. Core User Journeys

### Journey A: Admin Setup & Analytics
1. Admin logs into the studio with lightweight role credentials.
2. Configures one or more **AI Model Profiles** (provider, model ID, API key or env ref, temperature, max tokens, cost per 1K tokens, role: `CODING` / `EVALUATOR` / `BOTH`, plus built-in deterministic `MOCK` provider for offline/CI verification).
3. Creates a **Coding Problem**: title, difficulty, language (`python` | `typescript` | `go`), time limit, multi-file starter repo, visible tests, hidden tests, default Coding AI policy (model profile, system prompt, max turns/tokens), and weighted **Rubric** (dimensions, weights summing to 100%, 1–4 level anchor descriptions).
4. After interviews conclude, opens the **Admin Dashboard** to inspect volume, hire/pass rates, problem difficulty & hidden-test pass rates, AI token/cost metrics, and AI-vs-Human scoring calibration deltas.

### Journey B: Interviewer Live Console & Hiring Decision
1. Interviewer creates an interview session selecting a Problem (locking an immutable **Problem + Rubric Version Snapshot**), Candidate info, optional model/policy overrides, and duration.
2. Generates and copies the Candidate's unique invite link (`/i/<inviteToken>`).
3. Opens the **Interviewer Console** for the session:
   - Tracks candidate status transitions in real time (`SCHEDULED -> LOBBY -> ACTIVE -> SUBMITTED/TIMED_OUT -> EVALUATING -> REVIEWED -> DECIDED`).
   - Streams live updates (SSE/WebSocket): candidate's current code files, AI chat prompts/responses & applied blocks, test runs, remaining timer, and integrity signals (e.g., large paste, focus change).
   - Captures private **timestamped interviewer notes** (optionally tagged by rubric dimension).
   - Can trigger live controls: **Extend Timer** (+5/+10/+15 min) or **Inject Follow-Up Prompt** (e.g., Stage 2 requirement banner shown to candidate).
4. Once submitted (or auto-submitted on timeout), watches automatic evaluation complete, scrubs the **Session Replay Timeline**, inspects the **Evidence-Grounded AI Evaluation**, optionally overrides individual rubric scores with rationale, writes qualitative feedback, selects a **Final Decision** (`STRONG_HIRE` | `HIRE` | `LEAN_HIRE` | `LEAN_NO_HIRE` | `NO_HIRE`), and locks/exports the complete Artifacts Packet.

### Journey C: Candidate Coding Session
1. Candidate opens `/i/<inviteToken>` -> lands in **Lobby** showing role/problem metadata, duration, allowed AI rules, and clear transparency notice (code, AI prompts, and test runs are recorded for evaluation).
2. Clicks **Start Interview** -> transitions session to `ACTIVE` and starts server-authoritative countdown.
3. Works inside the **Candidate Workspace**:
   - Multi-file Explorer + **Monaco Editor** with syntax highlighting and auto-save (resilient to page reload / reconnect).
   - Problem statement panel (plus any interviewer follow-up banners).
   - **Run Visible Tests** button + stdout/stderr/test summary output panel.
   - **AI Assistant Sidebar Chat**: automatically attaches active file (and optional selected lines/error output) as context; streams answers; shows remaining turn/token budget; provides **One-Click Apply Code Block** to replace active file or selection (with instant undo/revert and telemetry event logged).
4. Clicks **Submit Interview** (or auto-submits when timer expires) -> workspace becomes read-only and confirmation screen appears.

---

## 4. Functional Requirements (MVP Scope)

### F1. Session Lifecycle State Machine
```
SCHEDULED ──(candidate opens link)──> LOBBY
LOBBY     ──(candidate accepts & starts)──> ACTIVE
ACTIVE    ──(candidate submits)──> SUBMITTED ──> EVALUATING
ACTIVE    ──(server timer expires)──> TIMED_OUT ──> EVALUATING
EVALUATING ──(pipeline succeeds)──> REVIEWED
EVALUATING ──(pipeline fails)──> EVALUATION_FAILED ──(retry)──> EVALUATING
REVIEWED  ──(interviewer submits final decision)──> DECIDED
```
- All transitions are server-authoritative and idempotent (e.g., double-submit or simultaneous timeout + submit cannot corrupt state or trigger duplicate evaluations).

### F2. Configurable AI Model Layer (Vercel AI SDK)
- Unified provider registry supporting:
  - OpenAI (`@ai-sdk/openai`)
  - Anthropic (`@ai-sdk/anthropic`)
  - Google Gemini (`@ai-sdk/google`)
  - OpenAI-Compatible Custom Endpoint (e.g., OpenRouter, vLLM, Ollama)
  - Deterministic `MOCK` Provider (zero external keys needed for local development, unit tests, and Playwright E2E tests)
- Configurable per model profile: `provider`, `modelId`, `baseUrl`, `apiKeyEnvVar` or encrypted DB secret, `temperature`, `maxOutputTokens`, `inputCostPer1k`, `outputCostPer1k`, `enabled`.
- Per-session Coding AI policy: model profile, system prompt, max turns, max total tokens, whether active file context is included.
- Strict prompt boundary: Coding AI context includes ONLY problem statement, starter/current candidate files, and visible test output—**never** hidden test files or rubric criteria.

### F3. Multi-Language Problem Bank & Versioned Rubrics
- Supported MVP languages:
  1. **Python** (`pytest` / `unittest`)
  2. **TypeScript / JavaScript** (`vitest` / `node --test`)
  3. **Go** (`go test ./...`)
- Each problem contains:
  - Metadata: slug, title, difficulty (`EASY` | `MEDIUM` | `HARD`), language, default duration, tags, version integer.
  - Files: multi-file starter tree (`path`, `content`, `readOnly` flag).
  - Test suites: `visibleTests` (candidate can run & read) and `hiddenTests` (server runs only during evaluation).
  - Structured **Rubric**: list of dimensions `{ key, name, description, weight, scaleMin (1), scaleMax (4), anchors: Record<1|2|3|4, string> }`.
- When an interview session is created, a frozen snapshot of Problem + Tests + Rubric + AI Policy is attached to the session (`ProblemSnapshot`) so later edits never mutate historical records.
- Ship with **3 curated seed problems** (1 Python, 1 TypeScript, 1 Go) with realistic multi-file bugs/features, visible + hidden tests, and full rubrics so the platform is immediately usable out of the box.

### F4. Candidate Workspace & AI Sidebar Chat
- Three-pane responsive layout:
  1. Left: Problem Statement (Markdown + Follow-Up announcements) + File Tree (create/edit non-readonly files).
  2. Center: Monaco Editor (multi-tab, auto-save debounced to backend) + Bottom Output Console (Visible test results, exit code, execution duration, stdout/stderr).
  3. Right: AI Assistant Sidebar (context toggle: active file / current selection / last test error, streaming chat messages, remaining budget badge, **Apply to Active File** button on fenced code blocks with confirmation/undo).
- Telemetry & Integrity signals captured passively:
  - Code snapshots (periodic + on run + on AI apply + on submit).
  - AI prompt, response, latency, token usage, and whether candidate clicked **Apply** and subsequently edited it.
  - Large external paste (> threshold chars not originating from AI Apply) and tab visibility changes—recorded strictly as neutral timeline events.

### F5. Sandboxed Code Execution
- **Primary mode (Docker Sandbox)**: Ephemeral container per run (`--network=none`, `--read-only` rootfs with tmpfs workdir, `--memory=256m`, `--cpus=0.5`, `--pids-limit=64`, hard wall-clock timeout e.g. 15s, non-root user).
- **Local Development Fallback mode**: Explicitly enabled via configuration (`SANDBOX_MODE=local-fallback` or `auto` when Docker daemon is unavailable), running in an isolated temp directory with stripped environment variables (no secrets/API keys), hard timeout (`AbortController` / process tree kill), and runtime detection (clearly reports if `go` / `python3` / `node` binary is absent on host rather than crashing).
- All execution outputs are size-capped (e.g., 64 KB stdout/stderr) to prevent log flooding.

### F6. Persistent Interview Artifacts & Replay
Every session persists and serves an immutable **Artifacts Bundle**:
1. `WorkspaceSnapshot[]`: Timestamped file states + computed diffs from starter code.
2. `AiMessage[]`: Full prompt/response history, attached context metadata, model ID, token counts, cost estimate, apply actions.
3. `ExecutionRun[]`: Every visible run and post-submit hidden evaluation run (pass/fail counts, test cases, stdout/stderr, runtime ms, sandbox mode).
4. `TimelineEvent[]`: Unified chronological stream (lifecycle transitions, file edits, runs, AI interactions, integrity signals, interviewer notes/interventions).
5. `EvaluationReport`: Deterministic metrics + AI Rubric evaluation + Interviewer overrides + Final decision.
- Supports **Artifact Export** as structured JSON and human-readable Markdown hiring packet.

### F7. Hybrid Automated Evaluation & Human Decision
- Triggered automatically upon `SUBMITTED` or `TIMED_OUT` (with manual re-run option for interviewers).
- **Step 1 — Deterministic Metrics**:
  - Visible & Hidden test pass rates (`passed / total`).
  - Final diff stats (files touched, lines added/removed).
  - AI collaboration stats (prompt count, total tokens, estimated cost, AI code blocks applied, post-apply manual edits).
  - Time spent and integrity signal counts.
- **Step 2 — Grounded LLM Rubric Grading**:
  - Evaluator LLM receives: Problem statement, Rubric criteria, Deterministic Metrics, Final Code Diff, Key Intermediate Snapshots, and AI Chat Transcript.
  - Outputs strict schema-validated JSON: per-dimension score (1–4), weighted total score (0–100), strengths, risks/concerns, overall summary, and **mandatory evidence citations** referencing real IDs (`file:<path>:L<n>`, `run:<id>`, `chat:<id>`).
- **Step 3 — Interviewer Input & Final Decision**:
  - Interviewer sees side-by-side AI score vs. Manual Override input per rubric dimension (auto-recalculating weighted total and storing `humanAiDelta`).
  - Adds structured written feedback + selects final hiring decision + submits/locks decision (with audit timestamp & author).

### F8. Interviewer Console
- **Sessions Dashboard**: Filterable table (status, problem, language, decision, search by candidate) + quick "New Interview" modal.
- **Live & Replay Session View**:
  - Real-time status badge, server-synced countdown, live code viewer (read-only Monaco), live AI chat feed, live test run history.
  - Live controls: Add timestamped private note (with optional rubric tag), Extend Time, Send Follow-Up Prompt.
  - Post-submit **Timeline Scrubber** to step through code snapshots, runs, and AI prompts chronologically.
  - **Evaluation & Decision Panel** + Export Packet button.

### F9. Admin Statistics Dashboard
- Global filters: Date range, Problem, Language, Model Profile, Interviewer.
- KPI cards & breakdown views:
  1. **Funnel & Outcomes**: Total sessions, completion rate, decision distribution (Hire vs. No Hire rate).
  2. **Problem Calibration**: Per-problem average weighted score, hidden test pass rate, median completion duration.
  3. **AI Usage & Cost**: Avg prompts/session, total & average tokens, estimated LLM spend (Coding vs. Evaluator), breakdown by model profile.
  4. **Evaluator Calibration**: Mean absolute difference between AI automated score and Interviewer final score, plus per-interviewer scoring distribution.

### F10. Explicit Non-Goals (Post-MVP)
To keep MVP focused and shippable with high quality, the following are **out of scope for v1.0**:
- Built-in WebRTC audio/video calling (interviewers use Zoom/Meet/Teams alongside the studio).
- Multi-cursor simultaneous CRDT pair-editing by interviewer and candidate (interviewer view is real-time read-only observation + follow-up messaging).
- Agentic autonomous CLI tool-use / multi-step shell execution by AI (MVP AI is contextual sidebar chat + one-click code block apply).
- Enterprise SSO / SAML / OIDC & multi-tenant org isolation (MVP uses lightweight role-based session auth + candidate invite tokens).
- Full interactive PTY bash terminal inside browser (MVP provides structured Run Tests + stdout/stderr output panel).

---

## 5. Non-Functional Requirements

| Category | Requirement |
| :--- | :--- |
| **Security & Isolation** | Zero exposure of hidden tests, rubrics, interviewer notes, or API keys to candidate APIs or Coding AI prompts. Strict server-side RBAC on every route handler and SSE stream. Sandboxed code execution with timeout/memory/network limits. |
| **Database Portability** | Prisma schema designed cleanly for SQLite in local dev and zero-friction switch to PostgreSQL in production (avoiding SQLite-incompatible raw SQL or non-portable column hacks). |
| **Reliability** | Auto-save workspace every ≤ 2s debounce; page refresh restores full editor & chat state; idempotent submission and evaluation jobs. |
| **Testability & Verification** | Core domain logic covered by Vitest unit/integration tests; complete Admin -> Interviewer -> Candidate -> Evaluator -> Analytics loop verifiable end-to-end via Playwright browser automation using the built-in `MOCK` AI provider (and optionally live LLM providers when keys are supplied). |
| **Cost Control** | Hard per-session token/turn cap enforced server-side before invoking LLM providers. |

---

## 6. Stage 1 Acceptance Criteria (Mapped to Stage 6 Verification)

1. **Admin Flow**: Admin can create/configure a Coding model profile and Evaluator model profile, author a multi-file problem with visible/hidden tests and weighted Rubric, and inspect Admin Dashboard metrics.
2. **Interviewer Flow**: Interviewer can create a session, copy candidate invite token, observe candidate code/chat/tests live in Interviewer Console, add timestamped notes, extend time / send follow-up, review AI evaluation with evidence citations, override rubric scores, submit final decision, and export artifacts.
3. **Candidate Flow**: Candidate can enter via one-time link, accept Lobby rules, edit multi-file code (Python / TS-JS / Go), chat with AI using active file context, apply a suggested code block in one click, run visible tests, reload without losing work, and submit.
4. **Security & Isolation**: Candidate API/token cannot access hidden tests, rubrics, interviewer notes, or admin/interviewer endpoints (verified by automated tests).
5. **Persistence & Analytics**: All artifacts survive server restart and accurately reflect in Interviewer Replay and Admin Dashboard statistics.

---

## 7. Open Questions & Default Assumptions (For Confirmation Before Stage 2)

| # | Topic | Default Assumption for Stage 2 (Design) | Alternative Options |
| :--- | :--- | :--- | :--- |
| **Q1** | **Monorepo Package Manager** | Use **npm workspaces** (`npm` 11.x is already installed locally; `pnpm` is not installed). | Install `pnpm` globally and use `pnpm-workspace.yaml`. |
| **Q2** | **Go Execution Locally** | Docker Sandbox executes Python, Node/TS, and Go via standard images; on this machine `go` is not installed locally, so **local-fallback mode** runs Python & Node natively and reports a clean capability warning (or uses Docker when available) for Go. | Also install Go locally on host, or require Docker for Go runs. |
| **Q3** | **Real-Time Transport** | Use **SSE (Server-Sent Events)** + REST mutations inside Next.js App Router (zero extra WebSocket daemon needed, simple deployment, smooth reconnection). | Dedicated WebSocket server (`ws` / Socket.IO) as a separate worker process. |
| **Q4** | **Candidate Invite Token Reuse** | "One-time invite link" binds to a candidate browser session cookie upon first Lobby entry (allowing candidate page refresh/reconnect while preventing a second unrelated browser/person from hijacking the link). | Strictly single-use URL with no refresh recovery, or reusable link until `SUBMITTED`. |
| **Q5** | **AI Apply Code Block UX** | Clicking **Apply** replaces the active file (or currently selected lines if selection exists) and shows an inline **Undo Apply** toast + logs an `AI_CODE_APPLIED` event with diff metrics. | Side-by-side Monaco Diff Editor modal before confirming apply. |

---

*Stage 1 Exit Criteria: PRD covers all user personas, state machine, configurable models, versioned rubrics, sandboxed execution, artifacts persistence, grounded evaluation, console/admin views, non-goals, and verification criteria. Ready for stakeholder review before transitioning to Stage 2: Design.*
