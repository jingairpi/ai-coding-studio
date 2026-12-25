# System & Architecture Design — AI Interview Studio

- **Repository**: `github/ai-interview-studio`
- **Prerequisite**: [01-prd.md](./01-prd.md)

---

## 1. High-Level Architecture & Monorepo Layout

```mermaid
flowchart LR
  subgraph Client["Browser Clients (Dynamic Brand Theme + CSS Variables)"]
    C["Candidate Workspace\n(Monaco + Inline Hunk Diff + Streaming AI + Per-Test Runner)"]
    I["Interviewer Console\n(Live SSE + Presence/Follow + Phase Reveal + Rubric Override)"]
    A["Admin Studio\n(Analytics + Models + Problems + Branding Config)"]
  end

  subgraph WebApp["apps/web (Next.js App Router + Route Handlers)"]
    Auth["RBAC & Cookie Binding Guard"]
    API["REST API + Streaming Chat + SSE Event Hub"]
    Eval["Hybrid Evaluation & Export Service"]
  end

  subgraph Packages["Shared Monorepo Packages"]
    Shared["packages/shared\n(Schemas, State Machine, Scoring, Line Diff, Security)"]
    AI["packages/ai\n(Vercel AI SDK Stream, Crypto, Prompts, Evaluator, Router Proxy)"]
    Sandbox["packages/sandbox\n(Docker + Local Fallback, Single-Test Filter)"]
  end

  subgraph Storage["Persistence & Execution"]
    DB["Prisma ORM (SQLite dev / PostgreSQL prod)"]
    Exec["Ephemeral Docker / Isolated Temp Worker"]
    LLM["External LLM APIs / Local Ollama / Mock"]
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
  Sandbox --> Exec
  AI --> LLM
```

---

## 2. Database Schema & Portability Strategy

All models in `apps/web/prisma/schema.prisma` use portable types (`String` for validated enum/JSON payloads, `Int`, `Float`, `Boolean`, `DateTime`) validated by Zod schemas in `packages/shared`, guaranteeing zero-rewrite portability between SQLite and PostgreSQL.

### Core Entities
- **`BrandConfig`** (singleton `id = "default"`): `appName`, `tagline`, `logoUrl`, `primaryColor`, `accentColor`, `surfaceColor`, `ideSurfaceColor`, `updatedAt`.
- **`User`**: `id`, `email`, `name`, `role` (`ADMIN` | `INTERVIEWER`), `passwordHash` (`scrypt`).
- **`ModelProfile`**: `id`, `name`, `provider`, `modelId`, `roleScope`, `baseUrl`, `apiKeyEnvVar`, `encryptedApiKey` (AES-256-GCM), `maskedKeyHint`, `temperature`, `maxOutputTokens`, `inputCostPer1k`, `outputCostPer1k`, `enabled`.
- **`Problem`**: `id`, `slug`, `title`, `descriptionMd`, `assistantContext`, `language`, `difficulty`, `defaultDurationMin`, `version`, `starterFilesJson`, `visibleTestsJson`, `hiddenTestsJson`, `hiddenPhasesJson`, `rubricJson`, default AI policy fields.
- **`InterviewSession`**:
  - Identity & Auth: `inviteTokenHash`, `inviteTokenEncrypted`, `candidateName`, `candidateEmail`, `candidateBindingHash`.
  - Lifecycle: `status`, `endedByInterviewer`, `preEndStatus`, `durationSec`, `extraTimeSec`, `startedAt`, `expiresAt`, `submittedAt`, `completedAt`.
  - Frozen Snapshots: `problemVersion`, `problemSnapshotJson` (includes `assistantContext` and `hiddenPhases`), `rubricSnapshotJson`, `aiPolicySnapshotJson`.
  - Live Collaboration & Progressive Disclosure: `revealedPhaseIdsJson`, `followUpPromptsJson`, `candidateActiveFile`, `candidateLastSeenAt`, `pendingAiReviewNote`, `lastSeq`.
  - Usage Accounting: `aiTurnsUsed`, `aiTokensUsed`, `estimatedCodingCostUsd`.
- **`WorkspaceFile`**, **`WorkspaceSnapshot`**, **`AiMessage`** (with `planMode`, `hunksKept`, `hunksUndone`), **`ExecutionRun`**, **`TimelineEvent`** (monotonic per-session `seq`), **`InterviewerNote`**, **`EvaluationReport`** (with `openQuestionsJson`).

---

## 3. Streaming AI, Inline Diff Review & Multi-File Context

### 3.1 Streaming Turn Architecture & Reconnect Replay
- `POST /api/candidate/chat` atomically reserves 1 turn against `aiTurnsUsed < maxTurns && aiTokensUsed < maxTokens`, validates session is `ACTIVE`, persists the `USER` message, and returns a `text/event-stream` response (`event: delta`, `event: done`, `event: error`).
- Active in-flight turns are tracked in a global `activeTurnStore` (`globalThis.__aisActiveTurns`) keyed by `sessionId`. If a candidate reloads mid-stream, `GET /api/candidate/chat?replay=1` replays accumulated chunks and streams the remainder seamlessly.
- **Role-Separated Error Handling**: If upstream LLM invocation fails, the reserved turn is refunded, a `SYSTEM` `AI_ERROR` timeline event with full diagnostic detail is emitted (`visibility: INTERVIEWER_ONLY`), and the candidate receives a sanitized non-leaking availability notice.

### 3.2 Multi-File Context, Plan Mode & Auto-Compaction
- `buildCodingPrompt()` structurally excludes `hiddenTests`, unrevealed `hiddenPhases`, and `rubric`.
- Included context:
  1. `problemTitle`, `problemDescriptionMd`, and optional `assistantContext` (high-level module map without spoilers).
  2. Visible workspace file tree (`visibleFilePaths[]`) so AI knows every module in the repo.
  3. Active file content + optional user selection + auto-attached latest visible test output when requested or when prompt mentions errors/tests (`mentionsTestOutput()`).
  4. Silent platform notes (never shown in candidate chat): `PLAN_NOTE` when `planMode: true`, and `pendingAiReviewNote` when candidate previously undid AI hunks.
  5. Automatic history compaction when estimated conversation tokens exceed 70% of `maxTokens`, summarizing older turns while keeping the latest window verbatim.

### 3.3 Inline Hunk Diff Review (`packages/shared/src/line-diff.ts` + `CodeEditor.tsx`)
- `computeLineDiffHunks(before, after)` computes clean contiguous change hunks `{ id, startLine, endLine, removedLines, addedLines }`.
- Applying an AI code block uses Monaco `editor.executeEdits("ai-apply", ...)` (preserving native `Ctrl/Cmd+Z` history) and activates inline Hunk Review overlays: green line decorations for additions, red view zones above each hunk for deletions, and clickable **Keep** / **Undo** buttons per hunk plus **Keep All / Undo All**.
- Each hunk action fires `POST /api/candidate/events` (`AI_HUNK_REVIEWED`), updating `AiMessage.hunksKept` / `hunksUndone`, queueing `pendingAiReviewNote` on undo, and feeding directly into `DeterministicMetrics`.

---

## 4. Progressive Hidden Phase Reveal & Live Presence / Follow Mode

- Unrevealed `hiddenPhases` live only inside `problemSnapshotJson` on the server; `toCandidateSessionDTO()` strips them completely until their `phase.id` is present in `revealedPhaseIdsJson`.
- `POST /api/sessions/[id]/control` supports:
  - `REVEAL_PHASE` (`phaseId`): appends `phaseId` to `revealedPhaseIdsJson`, materializes `phase.files` into `WorkspaceFile`, creates a `WorkspaceSnapshot`, and emits `PHASE_REVEALED` (`visibility: ALL`) so the candidate file tree & workspace update immediately via `/api/candidate/stream`.
  - `END_INTERVIEW`: stores `preEndStatus`, transitions `ACTIVE -> SUBMITTED`, freezes candidate actions, and triggers evaluation.
  - `RESUME_INTERVIEW`: allowed before `DECIDED`; restores `ACTIVE` status (granting minimum 5 min remaining if timer had elapsed) and notifies candidate live.
- **Presence & Follow Mode**:
  - Candidate workspace sends lightweight heartbeats / active-file updates (`POST /api/candidate/presence`), updating `candidateActiveFile` and `candidateLastSeenAt` and emitting `CANDIDATE_PRESENCE` (`INTERVIEWER_ONLY`).
  - Interviewer Console computes online status (`now - candidateLastSeenAt < 20s`) and offers a **Follow Candidate** toggle: when ON, switching tabs on the candidate side automatically switches the interviewer's live code viewer to the same file; when OFF, the interviewer navigates freely.

---

## 5. Sandbox Single-Test Filtering & Isolation

- `SandboxExecutionRequest` accepts optional `testNameFilter?: string` (strictly sanitized to `[A-Za-z0-9_.: -]+` to prevent argument/shell injection):
  - **Python**: `_ais_runner.py` filters discovered `unittest` test IDs by substring/exact match against `AIS_TEST_FILTER` env var.
  - **TypeScript / JavaScript**: `_ais_runner.mjs` passes `testNamePatterns` to `node:test`'s `run({ files, testNamePatterns })`.
  - **Go**: passes `["test", "-json", "-run", filterRegex, "./..."]` safely via `spawn` argument array (never shell interpolation).
- All path traversal, reserved runner filename (`_ais_runner.*`), read-only file, and hidden-test overwrite protections remain enforced.

---

## 6. Dynamic Organization Branding & Theming

- `BrandConfig` is stored in Prisma and served via public `GET /api/branding` (and SSR-injected as CSS custom properties `--brand-primary`, `--brand-accent`, `--brand-surface`, `--brand-ide-surface` on `<html>` in `apps/web/src/app/layout.tsx` so there is zero flash of unstyled default color!).
- Admin updates branding live via `PUT /api/admin/branding` (`/admin/branding`), supporting curated presets, custom hex pickers, custom app name/tagline, and logo URL or inline SVG/PNG upload (size-capped and MIME-validated).
- Exported `viewer.html` embeds the active `BrandConfig` so shared hiring packets carry the company's exact logo and color identity.

---

## 7. Real-Time Sync, Concurrency & Security Invariants
- Global singletons (`globalThis.__aisPrisma`, `globalThis.__aisEventBus`, `globalThis.__aisActiveTurns`) prevent duplicate instances across Next.js route chunks; SSE streams include a 1.5s DB catch-up poll (`seq > lastSentSeq`).
- Timeline sequence numbers are reserved via atomic `interviewSession.update({ data: { lastSeq: { increment: 1 } } })`; SQLite runs in `WAL` mode with `busy_timeout=5000`.
- AI turn budgets are reserved atomically via conditional `updateMany` before invoking upstream providers.
- Candidate SSE stream (`/api/candidate/stream`) strictly allowlists `visibility === "ALL"` events (`TIME_EXTENDED`, `FOLLOWUP_SENT`, `PHASE_REVEALED`, `STATUS_CHANGED`).
