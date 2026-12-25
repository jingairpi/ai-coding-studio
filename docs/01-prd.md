# Product Requirements Document (PRD) — AI Interview Studio

- **Repository**: `github/ai-interview-studio`
- **Status**: Active Specification

---

## 1. Executive Summary & First-Principles Framing

### 1.1 Problem Statement
Traditional coding interview platforms assume candidates write code in isolation without AI. Modern engineers routinely collaborate with AI assistants to comprehend multi-file codebases, design plans, write implementations, and debug failing tests. Banning AI measures memorization; allowing unconstrained AI without instrumentation destroys hiring signal.

### 1.2 First-Principles Product Thesis
An **AI Coding Interview Platform** maximizes **engineering signal-to-noise ratio** under five axioms:
1. **Realism**: Multi-file engineering codebases (Python, TypeScript/JavaScript, Go) with real test runners, single-case debugging, and an embedded streaming AI assistant with inline diff review and Plan Mode.
2. **Progressive Disclosure**: Multi-stage engineering interviews reveal follow-up specifications and files progressively on the interviewer's cue, keeping unrevealed phases invisible to both candidate and AI.
3. **Observability (Process + Outcome)**: Persist every code snapshot, AI prompt, inline hunk Keep/Undo decision, test execution, and timeline event as a replayable and exportable hiring packet.
4. **Controlled Fairness & Security**: Candidate code executes in an isolated sandbox; hidden evaluation tests, unrevealed phase files, rubrics, and model API keys are strictly isolated from candidates and the coding AI; token/turn budgets and AI policies are configurable per problem.
5. **Human-in-the-Loop Grounded Judgment & Brand Customizability**: Automated evaluation combines deterministic metrics (including hunk acceptance/rejection signals) with evidence-cited Rubric grading and debrief follow-up questions—while preserving interviewer notes, overrides, final decisions, and organization-wide configurable branding (colors and logo).

---

## 2. Target Users & Role-Based Access Control (RBAC)

| Role | Primary Responsibilities | Strict Access Boundaries |
| :--- | :--- | :--- |
| **Admin** | Configure LLM model profiles, customize platform branding (name, logo, color palette), author/version multi-file problems & rubrics, inspect organization analytics & calibration metrics. | Full platform access; API keys are encrypted at rest and masked in UI after save. |
| **Interviewer** | Create sessions, share one-time candidate links, monitor live presence & follow candidate navigation, reveal hidden phase files, send follow-ups, extend time, end/resume interviews, capture private timestamped notes, review replay & grounded AI evaluation, override rubric scores, lock final decision, export artifacts (JSON/Markdown/HTML). | Sees hidden tests, unrevealed phases, rubrics, diagnostic AI errors, and all artifacts; never receives raw encrypted API secrets. |
| **Candidate** | Join via browser-bound invite token, accept Lobby consent, edit multi-file workspace with inline AI diff review (`Keep` / `Undo`), toggle Plan Mode, stream AI chat with multi-file awareness, run full or single visible tests, submit solution. | **Strictly blocked** from hidden tests, unrevealed phase files, rubrics, interviewer notes, evaluation reports, diagnostic upstream AI errors, and staff APIs. |

---

## 3. Core Functional Requirements

### F1. Session Lifecycle & Controls
```
SCHEDULED ──(candidate joins link)──> LOBBY
LOBBY     ──(candidate accepts & starts)──> ACTIVE
ACTIVE    ──(candidate submits)──> SUBMITTED ──> EVALUATING
ACTIVE    ──(server timer expires)──> TIMED_OUT ──> EVALUATING
ACTIVE    ──(interviewer ends early)──> SUBMITTED ──> EVALUATING
SUBMITTED | TIMED_OUT | REVIEWED ──(interviewer resumes before decision)──> ACTIVE
EVALUATING ──(succeeds)──> REVIEWED ──(interviewer decides)──> DECIDED
EVALUATING ──(fails)──> EVALUATION_FAILED ──(retry)──> EVALUATING
```
- All transitions are server-authoritative and idempotent.
- Ending an interview immediately freezes candidate edits, sandbox runs, and AI calls; resuming restores active editing cleanly before a final decision is locked.

### F2. Configurable AI Model Layer & Streaming Resilience
- Multi-provider support via Vercel AI SDK: OpenAI, Anthropic, Google Gemini, OpenAI-Compatible (including local Ollama / OpenRouter / vLLM), and built-in deterministic `MOCK` provider.
- Coding model and Evaluator model are independently configurable per session.
- **True Streaming Chat**: Responses stream incrementally over SSE with in-memory turn snapshots and `replay=1` reconnection recovery so page reloads or brief disconnects never drop an in-progress AI response.
- **Role-Separated Error Handling**: Upstream key/quota/outage errors show a calm generic fallback to the candidate while surfacing exact actionable diagnostics and retry controls only to the interviewer.
- **Context Governance**: Coding AI automatically receives visible file tree paths, problem-level `assistantContext` (architecture overview without bug spoilers), active file, optional selection, and on-demand latest visible test output; conversations approaching 70% of the configured token budget trigger automatic context compaction.

### F3. Multi-Language Problem Bank, Hidden Phases & Versioned Rubrics
- Supported languages: **Python**, **TypeScript / JavaScript**, **Go**.
- Each problem defines:
  - Multi-file `starterFiles` (with per-file `readOnly` protection), `assistantContext`, `visibleTests`, `hiddenTests`.
  - Optional `hiddenPhases[]` (`{ id, title, files[] }`) withheld from candidate and AI until explicitly revealed by the interviewer.
  - Weighted `rubric` (dimensions summing to 100%, 1–4 anchor descriptions).
- Session creation freezes an immutable snapshot of Problem + Tests + Hidden Phases + Rubric + AI Policy.
- Supports Git-friendly directory synchronization (`exercises/<slug>/`) alongside Admin UI authoring.

### F4. Candidate Workspace, Inline Hunk Diff Review & Single-Test Debugging
- **Monaco IDE**: Multi-file tabs, file explorer, `executeEdits()` mutations preserving native `Ctrl/Cmd+Z` undo history, debounced autosave (flushed prior to AI prompts or test runs), clickable file-path links inside AI replies and test stack traces, and `Cmd+K` Command Palette.
- **AI Sidebar Chat**:
  - Streaming replies with **Plan Mode** toggle (writes structured plans to `plans/PLAN-<n>.md` before editing code).
  - **One-Click Apply** applies suggested changes and activates **Inline Hunk Diff Review** directly inside Monaco (green added lines, red removed lines above each hunk, per-hunk **Keep** and **Undo** controls, plus **Keep All / Undo All**).
  - Undoing AI hunks logs `AI_HUNK_REVIEWED` telemetry and attaches a silent review note on the candidate's next prompt so the AI respects rejected changes without cluttering visible chat.
- **Test Runner Drawer**:
  - Run full visible suite or click **Run** on any individual test case (`testNameFilter` across Python, Node/TS, and Go).

### F5. Sandboxed Code Execution
- **Docker Sandbox** primary mode (`--network=none`, memory/CPU/PID/capability/timeout caps) and explicit **Local Fallback** mode (isolated temp dir, stripped host secrets, detached process-group `SIGKILL` timeout, 64 KB output truncation, graceful runtime capability reporting).
- Candidate files are materialized first and strictly sanitized against path traversal, read-only overrides, hidden tests, and reserved runner filenames.

### F6. Persistent Artifacts, Replay & Offline Review Packet
- Persists workspace snapshots with line-level diffs, AI transcript with hunk review counters, visible & hidden execution runs, neutral integrity signals, interviewer notes, and chronological `TimelineEvent` logs.
- Exportable as **JSON**, **Markdown**, and a self-contained single-file interactive **`viewer.html`** styled with the organization's configured brand theme and logo.

### F7. Hybrid Grounded Automated Evaluation & Human Decision
- Runs deterministic checks (visible & hidden tests, diff stats, AI turns/tokens/cost, `hunksKept`, `hunksUndone`, `planModeUsed`, `postApplyEditCount`, integrity counts).
- Evaluator LLM grades strictly against the frozen Rubric with mandatory evidence citations (`run:<id>`, `chat:<id>`, `file:<path>:L<n>`) and generates **`openQuestionsForDebrief[]`** for follow-up interviews.
- Interviewer can override any dimension score (auto-recalculating deterministic weighted total and `humanAiDelta`), write qualitative feedback, and lock the final hiring decision.

### F8. Interviewer Console
- Filterable session dashboard + Create Session modal.
- Real-time SSE Live Console featuring:
  - **Candidate Online/Offline presence indicator** and **Follow Candidate** toggle (syncs candidate's active file view when enabled; allows independent inspection when disabled).
  - Live Workspace viewer + Snapshot Timeline Scrubber + Live AI Chat transcript + Test Runs.
  - Live Controls: Copy Invite Link, Reveal Hidden Phase(s), Extend Timer, Send Text Follow-Up, End / Resume Interview, Reset Candidate Binding, Retry Evaluation, Export (JSON / MD / HTML).
  - Private timestamped notes + Full Audit Timeline + Above-the-fold Evaluation & Decision workstation.

### F9. Admin Analytics & Configurable Platform Branding
- **Analytics Dashboard**: Volume, completion rate, hire rate, decision distribution, problem difficulty & hidden-test pass rates, AI spend & token usage by model, interviewer calibration, and human-AI score alignment.
- **Branding & Theme Studio (`/admin/branding`)**: Organization-wide configurable `appName`, `tagline`, `logoUrl` (URL or uploaded PNG/SVG data URI), `primaryColor`, `accentColor`, `surfaceColor`, and `ideSurfaceColor` (with curated presets + custom color pickers), live-applied across Login, Staff Console, Candidate Lobby & IDE, and exported `viewer.html`.

---

## 4. Non-Functional Requirements
- **Security & Isolation**: Zero exposure of hidden tests, unrevealed phases, rubrics, interviewer notes, raw API keys, or upstream provider secrets to candidates or Coding AI. Loopback model proxy architecture supported for isolated agentic extensions.
- **Database Portability**: Prisma schema portable between SQLite (local development) and PostgreSQL (production) with zero model or query rewrites.
- **Reliability**: Autosave, reconnect recovery, SSE stream catch-up via monotonic sequence numbers, idempotent state transitions, and atomic AI budget reservation.
- **Verification**: Full Vitest unit/integration suite plus Playwright multi-role Computer-Use E2E verification.
