# Stage 2: System & Architecture Design — AI Interview Studio

- **Repository**: `github/ai-interview-studio`
- **Version**: v1.0
- **SDLC Stage**: Stage 2 (PRD -> `Design` -> Design Verification -> Implementation Plan -> Implementation -> Verification)
- **Prerequisite**: [01-prd.md](./01-prd.md)

---

## 1. High-Level Architecture & Monorepo Structure

### 1.1 System Topology

```mermaid
flowchart LR
  subgraph Client["Browser Clients"]
    C["Candidate Workspace\n(Monaco + AI Chat + Test Console)"]
    I["Interviewer Console\n(Live SSE + Replay + Rubric Override)"]
    A["Admin Dashboard\n(Models + Problems + Analytics)"]
  end

  subgraph WebApp["apps/web (Next.js App Router + Route Handlers)"]
    Auth["RBAC & Token Guard\n(Signed HttpOnly Cookies)"]
    API["REST API + SSE Event Hub"]
    Eval["Hybrid Evaluation Service"]
  end

  subgraph Packages["Shared Monorepo Packages"]
    Shared["packages/shared\n(Types, Zod, State Machine, Scoring)"]
    AI["packages/ai\n(Vercel AI SDK + Mock + Crypto)"]
    Sandbox["packages/sandbox\n(Docker Runner + Local Fallback)"]
  end

  subgraph Storage["Persistence & Execution"]
    DB["Prisma ORM\n(SQLite dev / PostgreSQL prod)"]
    Docker["Ephemeral Docker / Isolated Temp Worker"]
    LLM["External LLM APIs / Mock Provider"]
  end

  C --> Auth
  I --> Auth
  A --> Auth
  Auth --> API
  API --> Shared
  API --> AI
  API --> Sandbox
  API --> Eval
  Eval --> Sandbox
  Eval --> AI
  API --> DB
  Eval --> DB
  Sandbox --> Docker
  AI --> LLM
```

### 1.2 Monorepo Layout (npm workspaces)

```text
ai-interview-studio/
├── package.json                  # npm workspaces root + scripts (dev, build, test, e2e)
├── tsconfig.base.json            # Shared strict TypeScript compiler options
├── docs/
│   ├── 01-prd.md
│   ├── 02-design.md
│   ├── 03-design-verification.md
│   ├── 04-implementation-plan.md
│   └── 05-verification-report.md
├── packages/
│   ├── shared/                   # Pure TS domain models, Zod schemas, state machine, rubric math, diff util
│   ├── ai/                       # Vercel AI SDK factory, Mock provider, AES-256-GCM key vault, prompts, evaluator
│   └── sandbox/                  # Docker & local-fallback runners for Python, TS/JS, Go + test output parsers
└── apps/
    └── web/                      # Next.js App Router app, Prisma schema/seed, UI components, API/SSE routes, Playwright E2E
```

### 1.3 Key Tech Stack Decisions & Rationale
1. **npm workspaces**: Zero extra toolchain bootstrap (`npm 11` bundled with Node 26), clean TypeScript project references / workspace transpilation via Next.js `transpilePackages`.
2. **Prisma ORM with 100% SQLite <-> PostgreSQL Portability**:
   - SQLite does not support native Prisma enums or `Json` columns identically to PostgreSQL without dialect friction.
   - **Design decision**: Store enums as validated `String` fields and structured payloads (starter files, rubric dimensions, evidence citations, deterministic metrics) as `String` JSON blobs validated at the boundary by Zod schemas in `packages/shared`. Switching from SQLite (`file:./dev.db`) to PostgreSQL requires only changing `provider = "postgresql"` in `prisma/schema.prisma` and `DATABASE_URL`, with zero query or model changes.
3. **SSE (Server-Sent Events) + DB-Backed Event Sequence**:
   - Next.js Route Handlers natively stream SSE (`ReadableStream` with heartbeat pings).
   - Every session event is first persisted as a `TimelineEvent` with a monotonic per-session `seq` integer, then emitted to an in-process `SessionEventBus`.
   - Clients connect to `/api/sessions/[id]/stream?afterSeq=<n>` (or `Last-Event-ID`). On reconnect or cold start, the server replays missed events from DB before streaming live events. This eliminates lost events and provides a clear migration seam to Redis Pub/Sub for multi-instance deployments.
4. **Vercel AI SDK (`ai` + `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/openai-compatible`)**:
   - Unified `streamText` / `generateText` interface with consistent usage accounting (`inputTokens`, `outputTokens`).
   - Built-in deterministic `MOCK` provider implemented as a first-class adapter in `packages/ai`, producing realistic language-aware code suggestions and structured grounded rubric evaluations so local dev and Playwright E2E run reliably with zero API cost.
5. **Monaco Editor (`@monaco-editor/react`)**:
   - Dynamically imported (`ssr: false`) with clean loading fallback; supports Python, TypeScript/JavaScript, and Go syntax highlighting, multi-file buffers, selection tracking (for AI context + Apply), and read-only mode in Interviewer Console.

---

## 2. Database Schema & Artifact Persistence Design

### 2.1 Entity-Relationship Overview

```mermaid
erDiagram
  User ||--o{ InterviewSession : conducts
  User ||--o{ InterviewerNote : writes
  User ||--o{ Problem : creates
  ModelProfile ||--o{ Problem : defaultCodingModel
  ModelProfile ||--o{ InterviewSession : codingModel
  ModelProfile ||--o{ InterviewSession : evaluatorModel
  Problem ||--o{ InterviewSession : spawns
  InterviewSession ||--o{ WorkspaceFile : currentFiles
  InterviewSession ||--o{ WorkspaceSnapshot : snapshots
  InterviewSession ||--o{ AiMessage : aiChat
  InterviewSession ||--o{ ExecutionRun : runs
  InterviewSession ||--o{ TimelineEvent : timeline
  InterviewSession ||--o{ InterviewerNote : notes
  InterviewSession ||--o| EvaluationReport : evaluation
```

### 2.2 Core Tables (Prisma Models)

1. **`User`**
   - `id` (cuid), `email` (unique), `name`, `role` (`ADMIN` | `INTERVIEWER`), `passwordHash` (`scrypt` salt:hash), `createdAt`, `updatedAt`.
2. **`ModelProfile`**
   - `id`, `name` (unique), `provider` (`OPENAI` | `ANTHROPIC` | `GOOGLE` | `OPENAI_COMPATIBLE` | `MOCK`), `modelId`, `roleScope` (`CODING` | `EVALUATOR` | `BOTH`), `baseUrl?`, `apiKeyEnvVar?`, `encryptedApiKey?`, `temperature` (Float, default 0.2), `maxOutputTokens` (Int, default 2048), `inputCostPer1k` (Float), `outputCostPer1k` (Float), `enabled` (Boolean), `createdAt`, `updatedAt`.
   - **Never returned raw**: API responses serialize `hasApiKey: boolean` + masked hint (`sk-...xxxx`) and omit `encryptedApiKey`.
3. **`Problem`**
   - `id`, `slug` (unique), `title`, `descriptionMd`, `language` (`python` | `typescript` | `go`), `difficulty` (`EASY` | `MEDIUM` | `HARD`), `defaultDurationMin` (Int, default 45), `version` (Int, default 1), `starterFilesJson`, `visibleTestsJson`, `hiddenTestsJson`, `rubricJson`, `defaultCodingModelId?`, `defaultSystemPrompt`, `defaultMaxAiTurns` (Int, default 20), `defaultMaxAiTokens` (Int, default 40000), `createdById?`, `createdAt`, `updatedAt`.
4. **`InterviewSession`**
   - `id`, `inviteTokenHash` (unique SHA-256 of raw invite token), `inviteTokenPreview` (for interviewer copy only when created, or stored encrypted for interviewer retrieval — see Stage 3 verification note!), `candidateName`, `candidateEmail`, `candidateBindingHash?` (SHA-256 of bound browser session nonce), `status` (`SCHEDULED` | `LOBBY` | `ACTIVE` | `SUBMITTED` | `TIMED_OUT` | `EVALUATING` | `EVALUATION_FAILED` | `REVIEWED` | `DECIDED`), `problemId`, `interviewerId`, `codingModelId`, `evaluatorModelId`.
   - **Immutable Snapshots** (frozen at session creation): `problemVersion`, `problemSnapshotJson` (title, description, language, starterFiles, visibleTests, hiddenTests), `rubricSnapshotJson`, `aiPolicySnapshotJson` (systemPrompt, maxTurns, maxTokens, allowFileContext).
   - **Timing**: `durationSec`, `extraTimeSec` (default 0), `startedAt?`, `expiresAt?`, `submittedAt?`, `completedAt?`.
   - **Counters**: `aiTurnsUsed` (Int), `aiTokensUsed` (Int), `estimatedCodingCostUsd` (Float), `lastSeq` (Int, default 0).
   - **Follow-ups**: `followUpPromptsJson` (array of `{ id, text, sentAt, authorId }`).
   - `createdAt`, `updatedAt`.
5. **`WorkspaceFile`** (Mutable current state for fast autosave/reload)
   - `id`, `sessionId`, `path`, `content`, `readOnly` (Boolean), `updatedAt`. Unique index `(sessionId, path)`.
6. **`WorkspaceSnapshot`** (Immutable historical checkpoints for Replay & Diff)
   - `id`, `sessionId`, `seq`, `trigger` (`INIT` | `PERIODIC` | `RUN` | `AI_APPLY` | `SUBMIT`), `filesJson`, `diffSummaryJson` (`{ filesChanged, linesAdded, linesRemoved }`), `createdAt`.
7. **`AiMessage`**
   - `id`, `sessionId`, `seq`, `role` (`USER` | `ASSISTANT`), `content`, `contextMetaJson` (`{ activeFile, hasSelection, includedLastError }`), `modelId`, `inputTokens`, `outputTokens`, `latencyMs`, `estimatedCostUsd`, `appliedCount` (Int, default 0), `createdAt`.
8. **`ExecutionRun`**
   - `id`, `sessionId`, `seq`, `kind` (`VISIBLE` | `HIDDEN_EVAL`), `language`, `sandboxMode` (`DOCKER` | `LOCAL_FALLBACK`), `status` (`PASSED` | `FAILED` | `ERROR` | `TIMEOUT` | `UNAVAILABLE`), `passedCount`, `totalCount`, `exitCode`, `durationMs`, `stdout`, `stderr`, `testCasesJson`, `createdAt`.
9. **`TimelineEvent`** (Unified Replay & SSE Feed)
   - `id`, `sessionId`, `seq` (unique per session `(sessionId, seq)`), `type` (`STATUS_CHANGED` | `FILE_SAVED` | `SNAPSHOT_CREATED` | `AI_PROMPT` | `AI_RESPONSE` | `AI_CODE_APPLIED` | `RUN_STARTED` | `RUN_COMPLETED` | `INTEGRITY_SIGNAL` | `NOTE_ADDED` | `TIME_EXTENDED` | `FOLLOWUP_SENT` | `EVALUATION_COMPLETED` | `DECISION_SUBMITTED`), `actorRole` (`CANDIDATE` | `INTERVIEWER` | `SYSTEM`), `visibility` (`ALL` | `INTERVIEWER_ONLY`), `payloadJson`, `createdAt`.
10. **`InterviewerNote`**
    - `id`, `sessionId`, `authorId`, `elapsedSec`, `rubricDimensionKey?`, `content`, `createdAt`.
11. **`EvaluationReport`** (1:1 per session, latest evaluation)
    - `id`, `sessionId` (unique), `evaluatorModelId`, `status` (`COMPLETED` | `FAILED`), `errorMessage?`, `deterministicMetricsJson`, `aiDimensionScoresJson` (`[{ dimensionKey, score, rationale, evidenceRefs }]`), `aiWeightedScore` (Float 0–100), `aiSummary`, `aiStrengthsJson`, `aiRisksJson`, `evaluatorInputTokens`, `evaluatorOutputTokens`, `evaluatorCostUsd`, `interviewerOverridesJson?` (`[{ dimensionKey, score, note }]`), `finalWeightedScore?` (Float 0–100), `humanAiDelta?` (Float), `interviewerSummary?`, `decision?` (`STRONG_HIRE` | `HIRE` | `LEAN_HIRE` | `LEAN_NO_HIRE` | `NO_HIRE`), `decisionRationale?`, `decidedById?`, `decidedAt?`, `createdAt`, `updatedAt`.

---

## 3. Auth, RBAC & Data-Leakage Prevention

### 3.1 Authentication Mechanism
- **Admin / Interviewer Auth**:
  - `POST /api/auth/login` verifies email + password (`crypto.scryptSync` + `crypto.timingSafeEqual`).
  - Sets `ais_staff_session` HttpOnly, SameSite=Lax cookie containing HMAC-SHA256 signed payload `{ userId, role, exp }` (secret from `SESSION_SECRET` env with deterministic dev default + warning).
  - Pre-seeded demo/dev accounts (`admin@studio.local` / `interviewer@studio.local`) clearly documented in `.env.example` and README, plus optional one-click role switcher only when `NODE_ENV !== 'production'`? Better: explicit login form with visible dev credentials hint so Playwright E2E exercises the real login path cleanly!
- **Candidate Invite Token & Browser Binding**:
  - When an interview is created, server generates a 32-byte random URL-safe token.
  - DB stores `inviteTokenHash = sha256(token)` and `inviteTokenEncrypted` (AES-256-GCM) so the interviewer can re-copy the link while `SCHEDULED`, and token lookup uses constant-time hash lookup.
  - On first Lobby visit (`POST /api/candidate/join`), server checks `session.status`:
    - If `candidateBindingHash` is null: generates a 32-byte `candidateNonce`, stores `sha256(candidateNonce)` in `candidateBindingHash`, sets `ais_candidate_session` HttpOnly cookie `{ sessionId, nonce }`, and transitions `SCHEDULED -> LOBBY`.
    - If `candidateBindingHash` already exists: verifies the caller's cookie `sha256(cookie.nonce) === session.candidateBindingHash`. If it matches (same browser refreshing/reconnecting), access is granted; if missing or mismatched (different browser/person), returns `403 FORBIDDEN` (`Invite link already claimed by another browser session`).
    - Admin/Interviewer can optionally click "Reset Candidate Binding" in Console if a candidate genuinely needs to switch laptops mid-interview.

### 3.2 Zero-Leakage DTO Projection Rules
Every candidate-facing API route (`/api/candidate/*`) MUST pass through a dedicated `toCandidateSessionDTO()` sanitizer that:
- Strips `hiddenTests` from `problemSnapshotJson`.
- Strips `rubricSnapshotJson`.
- Strips `InterviewerNote`s, `EvaluationReport`, and `INTERVIEWER_ONLY` timeline events.
- Strips `aiPolicySnapshotJson.systemPrompt` and any `ModelProfile` keys/URLs.
- Only exposes: `problem.title`, `problem.descriptionMd`, `problem.language`, `visibleTests`, current `files`, candidate's `aiMessages`, `VISIBLE` execution runs, `followUpPrompts`, timing (`expiresAt`, `remainingSec`), and budget counters (`turnsRemaining`, `tokensRemaining`).

---

## 4. Session State Machine & Concurrency Control

### 4.1 Valid Transitions (Enforced in `packages/shared/src/state-machine.ts`)
- `SCHEDULED -> LOBBY` (candidate joins via invite token)
- `LOBBY -> ACTIVE` (candidate accepts consent & starts; sets `startedAt = now`, `expiresAt = now + durationSec`)
- `ACTIVE -> SUBMITTED` (candidate clicks Submit; triggers async/background evaluation)
- `ACTIVE -> TIMED_OUT` (detected lazily on any candidate action or polled/checked by interviewer when `now >= expiresAt`; triggers evaluation)
- `SUBMITTED | TIMED_OUT | EVALUATION_FAILED -> EVALUATING` (atomic lock transition)
- `EVALUATING -> REVIEWED` (evaluation pipeline completes)
- `EVALUATING -> EVALUATION_FAILED` (evaluation fails unexpectedly)
- `REVIEWED -> DECIDED` (interviewer submits final hiring decision; locks decision unless Admin unlocks or explicit revision)
- `REVIEWED | DECIDED -> EVALUATING` (only via explicit interviewer "Re-run Evaluation" before `DECIDED`)

### 4.2 Idempotency & Race Prevention
- Every state transition uses Prisma conditional `updateMany({ where: { id, status: expectedFromStatus }, data: { status: targetStatus, ... } })`.
- If `count === 0`, the caller re-reads current state and returns an idempotent response (e.g., if `ACTIVE -> TIMED_OUT` already fired 10ms before candidate clicked Submit, Submit returns `200` with current state instead of corrupting state or launching two evaluations).
- Server-authoritative timer check (`checkAndEnforceTimeout(sessionId)`) runs before every candidate mutation (`save file`, `run tests`, `ai chat`, `submit`) and during Interviewer Console polling/SSE heartbeat.

---

## 5. Sandboxed Code Execution Engine (`packages/sandbox`)

### 5.1 Execution Modes
Configured via `SANDBOX_MODE` (`auto` | `docker` | `local-fallback`):
- **`docker` mode**:
  - Writes workspace files + runner harness into a fresh ephemeral temp directory (`/tmp/ais-run-<uuid>`).
  - Runs container with hardened flags:
    - `--rm`
    - `--network=none`
    - `--memory=256m --memory-swap=256m`
    - `--cpus=0.5`
    - `--pids-limit=64`
    - `--cap-drop=ALL`
    - `--security-opt=no-new-privileges`
    - `--read-only` with `--tmpfs /tmp:rw,noexec,nosuid,size=64m`
    - Bind mount workspace as read-only or ephemeral copy inside container working dir (`/work`) so host files cannot be tampered with; non-root user.
  - Images: `python:3.12-alpine`, `node:22-alpine`, `golang:1.23-alpine`.
- **`local-fallback` mode** (activated when `SANDBOX_MODE=local-fallback`, or `auto` when Docker daemon is unreachable/image missing):
  - Creates isolated temp directory (`fs.mkdtemp`), copies only the workspace files + selected test files (`visible` OR `hidden` — never both simultaneously unless hidden suite imports candidate code).
  - Spawns child process in a detached process group (`detached: true`) with **minimal sanitized `env`** (`PATH`, `HOME=<tempDir>`, `TMPDIR=<tempDir>` — zero process secrets like `DATABASE_URL`, `SESSION_SECRET`, `OPENAI_API_KEY`).
  - Hard timeout (default `12_000ms`) kills the entire process group (`process.kill(-pid, 'SIGKILL')`) and cleans up temp directory in `finally`.
  - Truncates `stdout` and `stderr` at `65_536` bytes each.
  - Detects runtime availability (`python3`, `node`, `go`); if a runtime is unavailable (e.g., `go` not installed locally without Docker), returns `status: 'UNAVAILABLE'` with an actionable diagnostic message instead of throwing an unhandled 500.

### 5.2 Language Runners & Structured Test Parsing
To guarantee zero external dependency downloads inside offline sandboxes (`--network=none`):
- **Python**: Runs built-in `python3 -m unittest discover -s tests -p "test_*.py" -v` (or custom JSON reporter wrapper injected by sandbox runner into temp dir!) — **even better**: inject a tiny zero-dependency `_ais_runner.py` that uses Python stdlib `unittest` and emits a structured JSON marker `__AIS_RESULT__:{...}` on stdout! Works on Python 3.9–3.15 with zero `pip install`.
- **TypeScript / JavaScript**: Uses Node.js built-in test runner (`node --test` + Node 22+/26 native TypeScript stripping `--experimental-strip-types` or native TS support on Node 26!) with a tiny `_ais_runner.mjs` using `node:test` reporter that emits `__AIS_RESULT__:{...}`. Zero `npm install` needed inside sandbox!
- **Go**: Runs `go test -json ./...` (native Go stdlib JSON test output!) and parses NDJSON `Action: "pass" | "fail"` events into structured test cases.

---

## 6. AI Layer & Grounded Evaluation Pipeline (`packages/ai`)

### 6.1 Secret Encryption (`crypto.ts`)
- DB-stored `encryptedApiKey` and `inviteTokenEncrypted` use `AES-256-GCM` with random 12-byte IV + auth tag, derived from `APP_ENCRYPTION_KEY` (32-byte key from env, with deterministic dev fallback + startup warning in non-production).

### 6.2 Coding AI Context & Budget Guard
Before calling Coding LLM on `POST /api/candidate/chat`:
1. Verify session is `ACTIVE` and not timed out.
2. Enforce budget atomically:
   - Check `session.aiTurnsUsed < policy.maxTurns` and `session.aiTokensUsed < policy.maxTokens`.
   - If exceeded, return `429` with clear budget-exhausted message (candidate can still code and run tests).
3. Assemble prompt strictly from allowed candidate-visible sources:
   - `system`: `policy.systemPrompt` + formatting guideline (use fenced code blocks with language tag so UI can render one-click Apply).
   - `user context`: Problem title & description, active file path + content (if enabled), selected code snippet (if provided), last `VISIBLE` test run output (if requested), plus recent conversation history (windowed to last 12 turns to control token cost).
   - **Invariant**: `hiddenTests` and `rubricSnapshot` are never passed to the function signature of `buildCodingPrompt()`.
4. Stream response back to candidate, persist both `USER` and `ASSISTANT` `AiMessage` records, increment `aiTurnsUsed` / `aiTokensUsed` / `estimatedCodingCostUsd`, and emit `AI_PROMPT` + `AI_RESPONSE` `TimelineEvent`s to SSE so Interviewer Console updates live.

### 6.3 Hybrid Grounded Evaluation Pipeline (`evaluateSession`)
Triggered on `SUBMITTED` / `TIMED_OUT`:
1. **Lock state**: `SUBMITTED | TIMED_OUT -> EVALUATING`.
2. **Hidden & Visible Verification Runs**: Execute both `visibleTests` and `hiddenTests` against candidate's final workspace files in sandbox, persisting `ExecutionRun` (`kind: HIDDEN_EVAL`).
3. **Deterministic Metrics Calculation**:
   - `visiblePassRate`, `hiddenPassRate`, `totalRuns`, `timeSpentSec`, `filesModified`, `linesAdded`, `linesRemoved`.
   - `aiTurnsUsed`, `aiTokensUsed`, `estimatedCodingCostUsd`, `aiApplyCount`, `postApplyEditCount` (whether candidate edited files after applying AI code — key signal of critical review vs. blind copy-paste!).
   - `largePasteCount`, `tabBlurCount` (neutral integrity signals).
4. **Grounded LLM Rubric Grading**:
   - Feed Evaluator model: Problem description, Rubric dimensions & 1–4 anchors, Deterministic Metrics, Unified Diff (starter -> final), AI Chat transcript (with message IDs `[chat:<id>]`), and Execution Run summaries (`[run:<id>]`).
   - Require strict JSON output matching `AiEvaluationOutputSchema` (Zod):
     - `dimensions[]`: `{ dimensionKey, score (1..4), rationale, evidenceRefs: string[] }`
     - `summary`, `strengths[]`, `risks[]`
   - Validate evidence refs & dimension keys against the session's frozen Rubric; compute `aiWeightedScore` deterministically using `computeWeightedScore()` in `packages/shared` (never trust LLM arithmetic!).
   - If Evaluator LLM fails JSON parsing once, execute 1 repair retry; if still failing, transition to `EVALUATION_FAILED` with error logged (never leaves session stuck in `EVALUATING`).
5. **Transition**: Persist `EvaluationReport` and atomically transition `EVALUATING -> REVIEWED` + emit `EVALUATION_COMPLETED` SSE event.

### 6.4 Deterministic Weighted Rubric Scoring Math (`packages/shared`)
For dimensions $d \in D$ with weights $w_d > 0$ ($\sum w_d = 100$) and integer/half-step scores $s_d \in [1, 4]$:
$$\text{WeightedScore} = \frac{\sum_{d \in D} w_d \cdot \frac{s_d - 1}{3}}{\sum_{d \in D} w_d} \times 100$$
- Maps 1.0 -> 0, 2.0 -> 33.3, 3.0 -> 66.7, 4.0 -> 100.0 (clean 0–100 scale, rounded to 1 decimal place).
- When Interviewer overrides any subset of dimensions, `effectiveScore(d) = override(d) ?? aiScore(d)` computes `finalWeightedScore`, and `humanAiDelta = round(finalWeightedScore - aiWeightedScore, 1)`.

---

## 7. API & SSE Contract Overview

### Auth
- `POST /api/auth/login` — Staff login (Admin / Interviewer)
- `POST /api/auth/logout` — Clear staff cookie
- `GET /api/auth/me` — Current authenticated staff user

### Admin (`/api/admin/*`, requires `ADMIN`)
- `GET / POST /api/admin/models` — List / create model profiles
- `PATCH / DELETE /api/admin/models/[id]` — Update / disable model profile
- `GET / POST /api/admin/problems` — List / create multi-file problem + rubric
- `GET / PATCH /api/admin/problems/[id]` — Inspect / update problem (bumps `version`)
- `GET /api/admin/analytics` — Aggregated dashboard metrics (supports query filters: `from`, `to`, `problemId`, `language`, `modelId`, `interviewerId`)

### Interviewer (`/api/sessions/*`, requires `INTERVIEWER` or `ADMIN`)
- `GET / POST /api/sessions` — List sessions (with filters) / create new session with frozen snapshots + invite link
- `GET /api/sessions/[id]` — Full session detail, current files, snapshots, chat, runs, notes, evaluation, timeline
- `GET /api/sessions/[id]/stream` — **SSE real-time stream** (`?afterSeq=n`) for Interviewer Console
- `POST /api/sessions/[id]/notes` — Add private timestamped interviewer note
- `POST /api/sessions/[id]/control` — Actions: `EXTEND_TIME` (`minutes`), `SEND_FOLLOWUP` (`text`), `RESET_CANDIDATE_BINDING`, `RERUN_EVALUATION`
- `POST /api/sessions/[id]/decision` — Submit rubric overrides, qualitative feedback & final hiring decision (`REVIEWED -> DECIDED`)
- `GET /api/sessions/[id]/export?format=json|md` — Download complete persisted Artifacts packet

### Candidate (`/api/candidate/*`, requires valid invite token / bound candidate cookie)
- `POST /api/candidate/join` — Validate invite token, bind browser cookie, transition `SCHEDULED -> LOBBY`, return sanitized DTO
- `GET /api/candidate/session` — Fetch current sanitized session state (files, visible tests, chat, runs, timer, follow-ups)
- `POST /api/candidate/start` — Accept lobby notice & transition `LOBBY -> ACTIVE`
- `PUT /api/candidate/files` — Debounced file save + periodic snapshot trigger
- `POST /api/candidate/run` — Execute `VISIBLE` tests in sandbox
- `POST /api/candidate/chat` — Stream Coding AI assistant response (enforcing budget & strict context boundary)
- `POST /api/candidate/events` — Record client telemetry (`AI_CODE_APPLIED`, `INTEGRITY_SIGNAL`: large paste / tab blur)
- `POST /api/candidate/submit` — Transition `ACTIVE -> SUBMITTED` & trigger evaluation pipeline

---

## 8. Frontend UX & Visual Design Direction

- **Design System**: Refined engineering studio aesthetic ("Linear / Vercel / Raycast" inspired).
  - **Staff Console (`/admin`, `/interviewer`)**: Clean light slate canvas (`#F8FAFC`), crisp `1px` borders (`#E2E8F0`), high-contrast slate typography, subtle semantic status pills (emerald for Passed/Hire, amber for Active/Evaluating, rose for Failed/No Hire, indigo for AI accent), tabular numerals for timers/tokens/scores.
  - **Candidate Coding Workspace (`/i/[token]`) & Live IDE Viewer**: Focused deep charcoal IDE surface (`#0F172A` / `#1E293B`) pairing seamlessly with Monaco `vs-dark`, collapsible file explorer, clean bottom test-runner drawer, and a crisp right-hand AI Assistant sidebar with one-click **Apply to Editor** + **Undo** bar.
- **Navigation Structure**:
  - `/login` — Staff login (Admin / Interviewer)
  - `/interviewer` — Interviewer Console dashboard (session list + Create Interview modal)
  - `/interviewer/sessions/[id]` — Live Monitoring + Timeline Replay + Grounded Evaluation + Rubric Override & Decision Workstation
  - `/admin` — Admin Analytics Dashboard (KPIs, Funnel, Problem Calibration, AI Cost, Human-AI Calibration)
  - `/admin/models` — Configurable AI Model Profiles CRUD
  - `/admin/problems` — Multi-File Problem Bank & Weighted Rubric Builder
  - `/i/[token]` — Candidate Lobby -> Active Workspace -> Submitted Confirmation

---

## 9. Stage 2 Exit Criteria
- [x] Monorepo package boundaries & portable Prisma schema defined.
- [x] Security boundaries, RBAC, encryption, and zero-leakage DTO rules specified.
- [x] State machine transitions and concurrency/idempotency strategy designed.
- [x] Sandbox execution isolation (Docker + local fallback) and zero-dep test runners designed for Python, TS/JS, Go.
- [x] Grounded hybrid evaluation pipeline & deterministic weighted scoring formula defined.
- [x] Complete REST + SSE API surface and frontend routes designed.

---

## 10. Design Revisions Applied from Stage 3 Verification
The following refinements were backtracked from [03-design-verification.md](./03-design-verification.md) and are mandatory for implementation:
1. **Strict Path & Runner Protection (`DV-01`)**: `sanitizeWorkspacePath()` rejects `..`, absolute paths, null bytes, reserved `_ais_runner.*` names, read-only files, and hidden test paths. Sandbox always materializes candidate files before writing immutable test suites and runner scripts.
2. **Atomic Timeline Sequence & SQLite WAL (`DV-02`)**: `appendTimelineEvent()` reserves `seq` via atomic `interviewSession.update({ data: { lastSeq: { increment: 1 } } })`. SQLite initializes with `WAL` mode and `busy_timeout=5000`.
3. **Global Singleton EventBus + DB Catch-Up (`DV-03`)**: `prisma` and `sessionEventBus` live on `globalThis`, and SSE streams run a 1.5s DB catch-up poll (`seq > lastSentSeq`) to guarantee zero missed events across HMR or multiple workers.
4. **Atomic AI Budget Reservation (`DV-04`)**: `POST /api/candidate/chat` atomically increments `aiTurnsUsed` via conditional `updateMany` *before* calling the LLM, refunding on pre-stream provider error.
5. **Candidate Live SSE Stream (`DV-05`)**: Added `GET /api/candidate/stream` strictly filtered to `visibility === 'ALL'` events (`TIME_EXTENDED`, `FOLLOWUP_SENT`, `STATUS_CHANGED`) so live interviewer interventions appear immediately in the Candidate Workspace.
6. **Node Version-Aware TS Execution (`DV-06`)**: Sandbox checks Node major version (using `--experimental-strip-types` on Node 22, native stripping on >=24) and uses erasable TypeScript + `node:test` across all TS templates.
7. **Non-Blocking Safe Evaluation Trigger (`DV-07`)**: `POST /api/candidate/submit` commits `ACTIVE -> SUBMITTED` synchronously and launches `triggerEvaluation(sessionId)` asynchronously with guaranteed error transition to `EVALUATION_FAILED` + SSE notification.

**Next**: Proceed to **Stage 4: Implementation Plan** (`docs/04-implementation-plan.md`).
