# AI Interview Studio — System & Architecture Design

- **Upstream Requirements**: [01-prd.md](./01-prd.md)
- **Design Principles**: First-principles engineering with minimal essential complexity. Supports both **local single-machine development** and **cloud multi-replica Kubernetes clusters** using relational database atomic leases and native ephemeral Kubernetes sandbox Pods — without introducing Redis, Kafka, or unnecessary distributed middleware.

---

# Part I. Top-Level Architecture Design

## 1.1 Design Goals & Architectural Constraints
1. **Strict Trust Boundaries**: Candidate browsers, untrusted code execution sandboxes, and external LLM providers occupy distinct trust domains; hidden tests, unrevealed phases, rubrics, and model API keys must never cross domain boundaries.
2. **Dual Deployment Modes (Local + Cloud Kubernetes)**:
   - **Local Development / Demo**: Single Next.js process + SQLite (WAL mode) + `local-fallback` or local Docker Desktop.
   - **Cloud Kubernetes Cluster**: Stateless multi-replica Next.js `Deployment` (`replicas >= 2`, split `/api/health?live=1` liveness and `/api/health` readiness probes, optional sticky-session Ingress cookies for sub-10ms local wake-up) + PostgreSQL + isolated ephemeral sandbox Pods in a dedicated `ais-sandbox` namespace invoked directly via the Kubernetes REST API (no host `/var/run/docker.sock` mount).
3. **Broker-Free Multi-Replica Consistency**: Atomic database lease columns (`activeChatTurnToken`/`activeChatTurnExpiresAt`, `evaluationLeaseUntil`) enforce cross-pod AI mutual exclusion and crash-safe evaluation recovery. SSE streams advance cursors strictly via ordered database reads (`seq > lastSeq`), guaranteeing gap-free cross-pod event delivery, binding-reset revocation, and Follow Candidate presence sync with zero Redis/broker overhead.
4. **Transparent Failure Domains**: In-process replay buffers preserve mid-stream continuity on reloads hitting a live replica; on replica restart or failover, all committed state, code files, messages, and events recover cleanly from the database, and expired leases are reclaimed automatically by surviving replicas.

## 1.2 System Context & Trust Boundaries
```mermaid
flowchart TB
  subgraph UntrustedClients["Trust Boundary A: User Browsers"]
    C["Candidate Workspace\n(Monaco + Inline Diff + Streaming AI + Single-Test Run)"]
    I["Interviewer Console\n(Live SSE + Follow Mode + Phase Reveal + Evidence Jump)"]
    A["Admin Workbench\n(Team + Models + Problems + Branding + Analytics)"]
  end

  subgraph TrustedApp["Trust Boundary B: Trusted Web Service (Next.js App Router)"]
    Auth["Auth, Invite Binding & Object-Level RBAC"]
    Session["Session Lifecycle, Workspace & Phase Reveal"]
    Realtime["Dual-Channel Realtime Hub\n(DB-Ordered SSE / Ephemeral Presence / AI Stream Replay)"]
    AiOrch["AI Orchestration, Dual-Track Budget & Secret Redaction"]
    EvalExport["Hybrid Evaluation Pipeline, Offline Export & Analytics"]
  end

  subgraph Persistence["Trust Boundary C: Trusted Persistence"]
    DB[("Relational Database\n(Prisma: SQLite WAL / PostgreSQL)")]
  end

  subgraph UntrustedCompute["Trust Boundary D: Untrusted Code Execution"]
    Sandbox["Sandbox Runner\n(K8s Ephemeral Pod / Docker Fail-Closed / Dev Local Fallback)"]
  end

  subgraph ExternalServices["Trust Boundary E: External / Private LLM Services"]
    LLM["Coding Model / Evaluator Model\n(OpenAI / Anthropic / Gemini / OpenAI-Compatible / Mock)"]
  end

  C --> Auth
  I --> Auth
  A --> Auth
  Auth --> Session
  Auth --> Realtime
  Auth --> AiOrch
  Auth --> EvalExport

  Session --> DB
  Realtime --> DB
  AiOrch --> DB
  EvalExport --> DB

  Session --> Sandbox
  EvalExport --> Sandbox
  AiOrch --> LLM
  EvalExport --> LLM
```

## 1.3 Logical Components & Data Ownership
| Component | Core Responsibilities | Exclusive Write Ownership |
| :--- | :--- | :--- |
| **Auth & Access Control** | Staff login/logout, password-reset cookie revocation, one-time candidate invite redemption, browser cookie binding, object-level session ownership | `User`, `InterviewSession.candidateBindingHash` |
| **Session & Workspace** | Session creation & snapshot freezing, state machine & timer enforcement, file autosave, hidden phase reveal, workspace snapshots | `Problem`, `InterviewSession` (status/timing/phases), `WorkspaceFile`, `WorkspaceSnapshot` |
| **Realtime Hub** | Single-transaction timeline append & wake-up broadcast, ephemeral presence fan-out, active AI stream replay buffer | `TimelineEvent`, `InterviewSession.lastSeq` |
| **AI Orchestrator** | Zero-leakage prompt assembly, local + DB lease turn mutual exclusion, dual-track budget enforcement, context compaction, diagnostic redaction | `ModelProfile`, `AiMessage`, `InterviewSession` (AI usage & chat lease) |
| **Sandbox Executor** | Path sanitization, K8s Pod / Docker / local dispatch, per-run random nonce verification, exact single-test filtering, normalized results | `ExecutionRun` |
| **Evaluation, Export & Analytics** | Frozen-snapshot evaluation, phase-scoped hidden tests, deterministic metrics, prompt-injection-hardened LLM scoring, evidence verification, decision locking, offline exports, analytics | `EvaluationReport`, `InterviewerNote`, `BrandConfig` |

## 1.4 Core Data-Flow Sequences

### 1.4.1 Submission, Asynchronous Evaluation & Epoch Isolation (`evaluationEpoch`)
```mermaid
sequenceDiagram
  participant U as Candidate / Interviewer
  participant API as Session API
  participant DB as Database
  participant Eval as Async Evaluator
  participant SB as Sandbox Runner
  participant LLM as Evaluator Model

  U->>API: Submit / End Early / Timeout
  API->>DB: Atomic ACTIVE -> SUBMITTED/TIMED_OUT + create SUBMIT snapshot
  API-->>U: Immediate confirmation (non-blocking)

  API->>Eval: Trigger async evaluation
  Eval->>DB: Atomic claim -> EVALUATING, increment evaluationEpoch, set evaluationLeaseUntil (+5m, renewed every 60s)
  Eval->>SB: Run visible + applicable hidden tests on frozen SUBMIT snapshot (Fail-Closed)
  SB-->>Eval: Standardized execution results
  Eval->>LLM: Redacted metrics + XML-delimited untrusted diff/chat + frozen applicable rubric
  LLM-->>Eval: Structured JSON scores & debrief questions
  Eval->>Eval: Schema validation + snapshot line-bound evidence verification + deterministic weighted score

  alt Session was resumed or retried (evaluationEpoch changed)
    Eval->>DB: Conditional update where(status=EVALUATING, evaluationEpoch=epoch) -> count=0
    Note over Eval,DB: Stale evaluation discarded silently; never overwrites newer attempt
  else Epoch still current
    Eval->>DB: Single transaction updates status -> REVIEWED, clears lease, upserts EvaluationReport
  end
```

### 1.4.2 Streaming AI Chat & Reload Replay
```mermaid
sequenceDiagram
  participant C as Candidate Browser
  participant Chat as Chat Route
  participant Store as ActiveTurnStore
  participant DB as Database
  participant LLM as Coding Model

  C->>Chat: POST /api/candidate/chat (Accept: text/event-stream)
  Chat->>Store: Synchronous tryAcquireInFlightSlot(sessionId) (409 on conflict)
  Chat->>DB: Atomic claimChatTurnLease (120s TTL, renewed every 30s; 409 on cross-pod conflict)
  Chat->>DB: Atomic prompt admission tx (ACTIVE + deadline + lease + budget) & insert USER AiMessage
  Chat->>Store: Register turnId, turnToken and streaming replay buffer
  Chat->>LLM: Stream response using visible-only context
  loop Incremental chunks
    LLM-->>Chat: delta chunk
    Chat->>Store: Append buffer & emit delta
    Chat-->>C: SSE event: delta
  end
  Note over C,Store: On reload, client reconnects GET /api/candidate/chat?replay=1 (local turnToken match or cross-replica DB wait)
  LLM-->>Chat: Finish with exact token usage
  Chat->>DB: Single lease-guarded tx: increment aiTurnsUsed/tokens/cost, clear lease, persist ASSISTANT AiMessage & TimelineEvent
  Chat->>Store: Mark completed (retain 30s for instant reconnect) and release local slot
  Chat-->>C: SSE event: done
```

### 1.4.3 Progressive Hidden Phase Reveal (Non-Overwriting)
```mermaid
sequenceDiagram
  participant I as Interviewer Console
  participant Ctrl as Control Route
  participant DB as Database
  participant Bus as Realtime Hub
  participant C as Candidate Workspace

  I->>Ctrl: POST REVEAL_PHASE (phaseId)
  Ctrl->>DB: Lock ACTIVE session row; create missing files or update existing readOnly files only (never overwrite candidate edits)
  Ctrl->>DB: Persist revealedPhaseIdsJson and PHASE_REVEALED(ALL) atomically, then create best-effort snapshot
  Ctrl->>Bus: Emit wake-up signal
  Bus-->>C: Candidate SSE catches up ordered DB events and refreshes file tree + notice
```

## 1.5 Key Technical Decisions & Trade-Offs
| Decision | Selected Approach | Rejected Alternative | Rationale |
| :--- | :--- | :--- | :--- |
| **Realtime Transport** | Single-transaction DB events + local `EventEmitter` wake-up + strictly DB-ordered `seq > lastSeq` catch-up + sticky-session Ingress cookies | Redis Pub/Sub / Kafka | `<10ms` local wake-up on same pod, guaranteed gap-free cross-pod delivery within 1.5s-2s with zero broker operations |
| **Cross-Pod Locks & Evaluation Recovery** | Atomic DB lease columns (`activeChatTurnToken/ExpiresAt`, `evaluationLeaseUntil`) with active renewal and 30s periodic expired-lease recovery | Redis Redlock / Celery / BullMQ | Single mechanism works identically on local SQLite and multi-replica cloud PostgreSQL without extra infrastructure |
| **Cloud K8s Code Execution** | Native Kubernetes ephemeral sandbox Pods in `ais-sandbox` (`NetworkPolicy` deny-all + `restricted` PSS + non-root read-only rootfs) | Host `/var/run/docker.sock` mount or privileged DinD | Native to containerd cloud clusters (GKE/EKS/AKS), eliminates container-escape risk, scales naturally across nodes |
| **Presence Sync** | Heartbeat updates `candidateLastSeenAt`/`candidateActiveFile` + ephemeral memory push + 1.5s DB diff check | Writing heartbeats into `TimelineEvent` | Prevents high-frequency heartbeat bloat in audit timelines while keeping Follow Candidate synced across replicas |
| **Result Anti-Forgery** | Per-run random 16-hex `runNonce` result marker (decoupled from K8s Pod name) + strict exit code, per-file/started-test completeness, and case-count checks | Static `__AIS_RESULT__:` marker | Blocks hardcoded marker spoofing and premature `process.exit(0)` / panic truncation at near-zero cost; active in-sandbox runtime tampering documented as residual risk |
| **Offline Report Security** | Full server-side `escapeHtml()` + strict inline CSP + uploaded logo Data URI / remote logo `onerror` monogram fallback | CDN scripts / remote stylesheets | Prevents XSS, eliminates SSRF, and guarantees 100% offline interactivity |

---

# Part II. Detailed Design

## 2.1 Monorepo Structure & Dependency Direction
Dependencies are strictly acyclic: `apps/web -> packages/{ai, sandbox, shared}` and `packages/{ai, sandbox} -> packages/shared`.

| Package | Core Modules & Responsibilities |
| :--- | :--- |
| `packages/shared` | Zod schemas and domain types (`ExercisePackageSchema`, `RubricTemplateSchema`, `normalizeAndValidateExercise`, canonical content hashing, optional `phaseId`, base-dimension invariant, integer score & unique override validation, frozen model configs), session state machine and timers, phase-scoped applicability filtering and deterministic rubric scoring, path/filter/branding security validators, true LCS contextual workspace diff (`diff.ts`) and line-level Hunk Diff with single-hunk revert (`line-diff.ts`) |
| `packages/ai` | AES-256-GCM secret encryption (fail-fast on missing/weak key in strict production), Vercel AI SDK multi-provider factory (strict key scoping without forwarding `OPENAI_API_KEY` to arbitrary endpoints, `safeTokenCount` against `NaN`), streaming coding assistant (`fullStream` error propagation + `AbortSignal.timeout(90_000)`, visible multi-file context & revealed phase briefs, Plan Mode, context compaction, diagnostic secret redaction, generic domain-neutral mock), prompt-injection-hardened rubric evaluator (escaped `</untrusted_*>` delimiters, accurate applicable hidden `TIMEOUT`/0-case handling, word-boundary rubric matching, snapshot line-bound evidence verification) |
| `packages/sandbox` | Kubernetes ephemeral Pod executor (`k8s-executor.ts` with POSIX PAX tar, startup-deadline patience on `Unschedulable` for Cluster Autoscaler, and head/tail log preservation), Docker and local-fallback executor (`executor.ts` with head/tail 64 KB output preservation, `.tmp` isolated `TMPDIR` for Go 1.24+, candidate `*_test.go` stripping), Fail-Closed isolation gate, nonce-tagged Python (`python3 -I` + explicit manifest-listed test loading)/Node (explicit manifest-listed tests)/Go (leaf subtest counting) runners and exact single-test filters |
| `apps/web` | Prisma schema & dual-DB preparation scripts, staff/candidate auth (fail-fast `SESSION_SECRET` in strict production, hidden dev quick-fill in strict production) & password-fingerprint cookie revocation, single-transaction event bus, streaming turn store, REST/SSE Route Handlers (incl. `/api/admin/rubrics`, `/api/admin/problems/import`, `/api/admin/problems/[id]/export`, per-session test-run mutex), three-role UI (resizable IDE, read-only visible test inspection, safe Markdown, submit confirmation, clickable evidence jumps, debounced SSE console refresh, Team & Branding & Rubric Template UI), JSON/MD/HTML exporters, single-source TypeScript exercise loader/sync (`scripts/exercise-loader.ts`, `scripts/sync-exercises.ts`, bundled via `esbuild` to `scripts/sync-exercises.mjs` in production containers) and sandbox catalog validator (`scripts/validate-exercises.ts`) |

## 2.2 Data Model, Constraints & Dual-Database Portability

### 2.2.1 Core Entities
- **`BrandConfig`** (singleton `id = "default"`): `appName`, `tagline`, `logoUrl`, `primaryColor`, `accentColor`, `surfaceColor`, `ideSurfaceColor`, `updatedAt` (also used as deterministic write-lock anchor for serializing concurrent last-admin mutations).
- **`User`**: `id`, `email` (unique), `name`, `role` (`ADMIN` | `INTERVIEWER`), `passwordHash` (`scrypt`).
- **`ModelProfile`**: `id`, `name` (unique), `provider`, `modelId`, `roleScope` (`CODING` | `EVALUATOR` | `BOTH`), `baseUrl`, `apiKeyEnvVar`, `encryptedApiKey` (AES-256-GCM), `maskedKeyHint`, `temperature`, `maxOutputTokens`, `inputCostPer1k`, `outputCostPer1k`, `enabled`.
- **`Problem`**: `id`, `slug` (unique), `title`, `descriptionMd`, `assistantContext`, `language`, `difficulty`, `defaultDurationMin`, `version`, `starterFilesJson`, `visibleTestsJson`, `hiddenTestsJson` (optional `phaseId`), `hiddenPhasesJson`, `rubricJson` (optional `phaseId`), `defaultCodingModelId`, `defaultSystemPrompt`, `defaultMaxAiTurns`, `defaultMaxAiTokens`.
- **`InterviewSession`**:
  - Identity & consent: `inviteTokenHash` (unique), `inviteTokenEncrypted`, `candidateName`, `candidateEmail`, `candidateBindingHash`, `consentAcceptedAt`.
  - Ownership, lifecycle & leases: `interviewerId`, `codingModelId`, `evaluatorModelId`, `status`, `evaluationEpoch` (integer default 0, incremented atomically on every evaluation claim and interview resume), `evaluationLeaseUntil` (cross-pod evaluation worker lease), `activeChatTurnToken` / `activeChatTurnExpiresAt` (cross-pod AI turn mutual-exclusion lease), `endedByInterviewer`, `durationSec`, `extraTimeSec`, `startedAt`, `expiresAt`, `submittedAt`, `completedAt`.
  - Frozen snapshots: `problemVersion`, `problemSnapshotJson`, `rubricSnapshotJson`, `aiPolicySnapshotJson` (freezes coding/evaluator model IDs, parameters, and pricing; API keys remain referenced via `ModelProfile` and are never copied into snapshots).
  - Collaboration & ordering: `revealedPhaseIdsJson`, `followUpPromptsJson`, `candidateActiveFile`, `candidateLastSeenAt`, `pendingAiReviewNote`, `lastSeq`.
  - Usage tracking: `aiTurnsUsed`, `aiTokensUsed`, `estimatedCodingCostUsd`, plus cumulative `totalEvaluatorInputTokens`, `totalEvaluatorOutputTokens`, `totalEvaluatorCostUsd` (preserved across reruns and resumes).
- **Cascading Session Artifacts** (`onDelete: Cascade`):
  - `WorkspaceFile`: `UNIQUE(sessionId, path)`
  - `WorkspaceSnapshot`: `INDEX(sessionId, seq)`, `trigger` (`INIT` | `PERIODIC` | `RUN` | `AI_APPLY` | `SUBMIT`)
  - `AiMessage`: `INDEX(sessionId, seq)`, `INDEX(sessionId, clientRequestId)` for indexed idempotency and reload replay lookups (with backward-compatible `contextMetaJson` fallback for legacy NULL rows), tracks `planMode`, `appliedCount`, `hunksKept`, `hunksUndone`, token/cost metrics
  - `ExecutionRun`: `INDEX(sessionId, seq)`, tracks `evaluationEpoch`, `kind` (`VISIBLE` | `VISIBLE_EVAL` | `HIDDEN_EVAL`), `sandboxMode` (`K8S_POD` | `DOCKER` | `LOCAL_FALLBACK`), `status`, `passedCount`, `totalCount`, `testCasesJson`
  - `TimelineEvent`: `UNIQUE(sessionId, seq)`, `INDEX(sessionId, seq)`
  - `InterviewerNote`: `INDEX(sessionId, createdAt)`, references `authorId`
  - `EvaluationReport`: `UNIQUE(sessionId)`, tracks `evaluationEpoch`, `status`, `deterministicMetricsJson`, `aiDimensionScoresJson` (with `insufficientEvidence?`), nullable `aiWeightedScore`, `openQuestionsJson`, evaluator token/cost metrics, `interviewerOverridesJson`, `finalWeightedScore`, `humanAiDelta`, `decision`, `decisionRationale`, `decidedById`, `decidedAt`.

### 2.2.2 Dual-Database Portability Strategy
- All columns use scalar types portable across SQLite and PostgreSQL (`String`, `Int`, `Float`, `Boolean`, `DateTime`); structured blobs are stored as JSON text validated at boundaries with `packages/shared` Zod schemas.
- SQLite enables `PRAGMA journal_mode = WAL` and `PRAGMA busy_timeout = 5000`; PostgreSQL uses native MVCC. `scripts/prisma-prepare.mjs` switches datasource provider cleanly (`sqlite` for local dev, `postgresql` for Docker/Kubernetes builds).

## 2.3 Authentication, Invite Binding & Object-Level Authorization
1. **Staff Auth & Immediate Password-Reset Revocation**: HttpOnly, SameSite=Lax HMAC-SHA256 signed session cookie carrying a 16-hex SHA-256 fingerprint of `user.passwordHash`. Passwords use random-salt `scrypt`. Resetting a user's password changes `passwordHash` and immediately invalidates all existing staff cookies across all replicas.
2. **Object-Level Ownership & Audit Protection**:
   - `ADMIN` can manage team accounts (`/api/admin/users`, `/api/admin/users/[id]`), access/control/export all sessions, and perform policy-driven session deletion (`DELETE /api/sessions/[id]` is `ADMIN`-only). Concurrent admin demotions/deletions serialize via a deterministic write lock on the singleton `BrandConfig` row inside the transaction before verifying `otherAdmins > 0`; deleting accounts referenced by sessions, notes, decisions, or authored problems is rejected (`409`) to preserve audit integrity.
   - `INTERVIEWER` can read, stream, note, control, export, and decide only their own assigned sessions (`session.interviewerId === staff.userId`; unauthorized access returns `403`). Private notes are filtered by author for non-admins.
3. **Candidate Invite Binding & Reset**:
   - Server stores `sha256(token)` for lookup plus an encrypted copy for interviewer sharing.
   - Joining sets a random `nonce` HttpOnly cookie and persists `candidateBindingHash = sha256(nonce)`, verified on every candidate API/SSE request.
   - `RESET_CANDIDATE_BINDING` clears `candidateBindingHash`, logs an `INTERVIEWER_ONLY` audit event, pushes ephemeral `BINDING_RESET` on the local pod, and triggers cross-pod disconnection within <= 2s via DB hash verification in `/api/candidate/stream`.
4. **Credential & Diagnostic Redaction**: Model API keys are encrypted at rest via AES-256-GCM; API responses return only `hasApiKey` and `maskedKeyHint`. Upstream errors (`AI_ERROR`, `EVALUATION_FAILED`) pass through `redactDiagnosticSecrets()` before persistence.

## 2.4 State Machine & Concurrency Controls
| Current State | Trigger | Actor | Guard | Target State | Atomic Side Effects |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `SCHEDULED` | Redeem invite | Candidate | Valid invite, unbound or matching cookie | `LOBBY` | Persist `candidateBindingHash` (`INIT` snapshot created at session creation) |
| `LOBBY` | Accept consent & start | Candidate | `consentAccepted === true` | `ACTIVE` | Persist `consentAcceptedAt`, `startedAt`, `expiresAt` |
| `ACTIVE` | Candidate submits | Candidate | `status === ACTIVE` | `SUBMITTED` | Single-transaction status transition + frozen `SUBMIT` snapshot; trigger async evaluation |
| `ACTIVE` | Interviewer ends early | Interviewer/Admin | `status === ACTIVE` | `SUBMITTED` | Same as above + `endedByInterviewer = true` + `INTERVIEW_ENDED` event |
| `ACTIVE` | Timer expires | System | `now >= expiresAt` | `TIMED_OUT` | Same as above + `STATUS_CHANGED` event |
| `SUBMITTED` / `TIMED_OUT` / `EVALUATION_FAILED` / `REVIEWED` | Claim evaluation | System | Allowed source status | `EVALUATING` | Single-transaction `evaluationEpoch + 1` + 5-min `evaluationLeaseUntil` (renewed every 60s) |
| `EVALUATING` | Evaluation succeeds | System | `status === EVALUATING && evaluationEpoch === epoch` | `REVIEWED` | Single-transaction status update, clear lease, upsert `EvaluationReport`, set `completedAt` |
| `EVALUATING` | Failure / Sandbox `UNAVAILABLE` | System | `status === EVALUATING && evaluationEpoch === epoch` | `EVALUATION_FAILED` | Single-transaction status update, clear lease, record redacted error for retry or manual scoring |
| `SUBMITTED` / `TIMED_OUT` / `EVALUATING` / `EVALUATION_FAILED` / `REVIEWED` | Resume interview | Interviewer/Admin | Atomic match on allowed source states | `ACTIVE` | `evaluationEpoch + 1`, clear lease and pre-decision `EvaluationReport`, ensure >= 5m remaining if expired, emit `INTERVIEW_RESUMED` |
| `REVIEWED` / `EVALUATION_FAILED` | Lock final decision | Assigned Interviewer/Admin | `expectedEvaluationEpoch` provided & matches; all applicable dimensions scored | `DECIDED` | Single-transaction atomic lock on `status + evaluationEpoch`; persist overrides, `finalWeightedScore`, `humanAiDelta` (`null` when manual/incomplete AI) |
| `DECIDED` | Any control/decision mutation | Any | — | Rejected (`409`) | All control and decision endpoints reject changes (Admin `DELETE` remains permitted) |

- **Cross-Pod Periodic Recovery & Lease Renewal (`recoverInterruptedSessionsOnce()`)**: Runs immediately on first session request and via an unref'd 30s background interval (plus SSE poll fallback). Expires overdue `ACTIVE` sessions, triggers stranded `SUBMITTED`/`TIMED_OUT` evaluations, and transitions `EVALUATING` rows whose `evaluationLeaseUntil` is null or expired (skipping local `activeEvaluations`) to `EVALUATION_FAILED` while appending an `EVALUATION_FAILED` timeline event so idle interviewer consoles update immediately.
- **Save vs. Freeze Boundary**: `PUT /api/candidate/files` locks the `ACTIVE` session row inside a single transaction (`status === ACTIVE && (!expiresAt || now < expiresAt)`), re-validates ancestor/descendant collisions against live rows, checks `existingFile.readOnly` (`403`) and `body.createOnly && existingFile` (`409`), and upserts `WorkspaceFile`.
- **Cross-Pod AI Turn Lease & Stream Recovery**: `POST /api/candidate/chat` acquires a local mutex and an atomic DB lease (`activeChatTurnToken`, `activeChatTurnExpiresAt`, renewed every 30s) before verifying `aiTurnsUsed < maxTurns`, and increments `aiTurnsUsed` only upon committing the `ASSISTANT` message so an owning-pod crash mid-stream never permanently loses a turn. On `GET /api/candidate/chat?replay=1`, the owning replica replays buffered deltas from memory; if the request reaches another healthy replica while the DB lease is active, that replica polls DB until the committed `ASSISTANT` response lands (or the lease expires) and emits `done`/`error` cleanly.

## 2.5 API Contracts & Unified Error Model
| Domain | Key Endpoints | Authorization | Idempotency & Conflict Control |
| :--- | :--- | :--- | :--- |
| **Health, Branding & Auth** | `GET /api/health` (`?live=1`), `GET /api/branding`, `PUT /api/admin/branding`, `POST /api/auth/login`, `POST /api/auth/logout` | Public / Admin / Public | `?live=1` process liveness; default checks DB + tables without leaking raw errors |
| **Team, Problems & Models** | `GET/POST /api/admin/users`, `PATCH/DELETE /api/admin/users/[id]`, `GET /api/admin/rubrics`, `GET/POST /api/admin/problems`, `GET/PATCH/DELETE /api/admin/problems/[id]`, `POST /api/admin/problems/import`, `GET /api/admin/problems/[id]/export`, `GET/POST /api/admin/models`, `PATCH/DELETE /api/admin/models/[id]`, `GET /api/admin/analytics` | Admin (model/problem/rubric reads allow Interviewer) | Unique email/slug/name returns `409`; serialized last-admin & audit-record protection returns `409` |
| **Sessions** | `GET/POST /api/sessions`, `GET/DELETE /api/sessions/[id]`, `POST /api/sessions/[id]/control`, `POST /api/sessions/[id]/notes`, `POST /api/sessions/[id]/decision`, `GET /api/sessions/[id]/export`, `GET /api/sessions/[id]/stream` | `DELETE` Admin-only; others Admin or assigned Interviewer | Invalid transitions / `DECIDED` lock / epoch mismatch return `409`; unauthorized ownership returns `403` |
| **Candidate Workspace** | `POST /api/candidate/join`, `GET /api/candidate/session`, `POST /api/candidate/start`, `PUT /api/candidate/files`, `POST /api/candidate/run`, `GET/POST /api/candidate/chat`, `POST /api/candidate/events`, `POST /api/candidate/presence`, `POST /api/candidate/submit`, `GET /api/candidate/stream` | Bound Candidate | Non-`ACTIVE` writes return `409`; concurrent AI turns return `409`; exhausted AI budget returns `429`; revoked binding returns `403` |

- **Unified Error Format**: `{ error: string, code?: string }` with standard HTTP codes: `400` validation, `401` unauthenticated, `403` forbidden/binding mismatch, `404` not found, `409` conflict/lock, `429` budget exhausted, `502` upstream model failure, `503` service unavailable.

## 2.6 Dual-Protocol Realtime Synchronization
1. **Persistent Event Streams (`/api/sessions/[id]/stream` and `/api/candidate/stream`)**:
   - `appendTimelineEvent()` atomically increments `interviewSession.lastSeq` and inserts `TimelineEvent` inside one DB transaction.
   - **Gap-Free Cross-Pod Ordering**: Local `EventEmitter` events act strictly as instant wake-up triggers for serialized DB catch-up (`catchUp()`), never advancing `lastSeq` directly. Only ordered DB reads (`seq > lastSeq`) advance `lastSeq`, making it impossible for a higher-seq local event to skip an unseen lower-seq event from a peer replica. Periodic 1.5s-2s polling backs up cross-pod wake-up.
   - Candidate streams strictly allowlist `visibility === "ALL"` events (`TIME_EXTENDED`, `FOLLOWUP_SENT`, `PHASE_REVEALED`, `INTERVIEW_ENDED`, `INTERVIEW_RESUMED`, `STATUS_CHANGED`) and verify `candidateBindingHash` every 2s to disconnect revoked devices across pods.
2. **Ephemeral Presence & Cross-Pod Follow Candidate**:
   - Heartbeats update `candidateLastSeenAt` and `candidateActiveFile` and enforce timeout. Same-pod subscribers receive instant ephemeral `presence` events; interviewer SSE's 1.5s check also detects online/offline flips (25s threshold) and `candidateActiveFile` changes across pods without polluting `TimelineEvent`.
3. **Streaming AI Replay & Cross-Pod Mutex (`POST /api/candidate/chat` & `GET /api/candidate/chat?replay=1`)**:
   - Acquires synchronous in-process `tryAcquireInFlightSlot(sessionId)` before async I/O, followed by cross-pod atomic `claimChatTurnLease()` (120s TTL renewed every 30s, released in `finally`). Reconnecting to `?replay=1` streams accumulated deltas and live chunks until `done`/`error`.

## 2.7 AI Orchestration, Dual-Track Budget & Context Governance
- **Allowlisted Context Assembly**: `buildCodingPrompt()` excludes `hiddenTests`, unrevealed `hiddenPhases`, and `rubric` at both type and runtime levels, sending only published problem text, `assistantContext`, visible file tree, active file, selection, and latest visible test output (when enabled or error keywords appear).
- **Dual-Track Capacity Separation**:
  - **Context Window Compaction**: Independent single-turn window (default `16,000` tokens); once full history exceeds 70%, older turns are condensed deterministically into bounded head/tail excerpts (no extra LLM call) while keeping the latest 4 messages verbatim.
  - **Cumulative Session Cap**: Uses frozen `codingModel` parameters, applies a `1.5x` conservative safety factor to rough input token estimation, rejects with `429` if remaining tokens after input `< 64`, and clamps `maxOutputTokens` to `min(frozenModel.maxOutputTokens, remainingAfterInput)`. `aiTurnsUsed` is incremented atomically inside the lease-guarded `ASSISTANT` completion transaction; upstream provider errors leave `aiTurnsUsed` unchanged and emit a redacted `INTERVIEWER_ONLY` `AI_ERROR` event, while abrupt pod termination releases the DB lease upon TTL expiry without deducting a turn.

## 2.8 Workspace Editing, Hunk Review, UX Ergonomics & Phase Merging
- **Resizable IDE, Safe Markdown & Submit Drain**: Candidate IDE provides pointer-event vertical/horizontal splitters and panel collapse toggles, XSS-safe zero-dependency React Markdown rendering (`MarkdownContent` with unconditional loop progress guard), and a Submit Confirmation Modal. Confirming submission immediately freezes editing, blocks AI apply/undo/create, and drains all revision-tracked dirty contents (`fileRevisionRef`) and the serialized session save chain (`saveChainRef`) before calling `/api/candidate/submit`. File creation sends `createOnly: true` to reject overwriting existing normalized paths (`409`).
- **Hunk Review & Evidence Deep-Links**: `computeLineDiffHunks()` renders inline Monaco decorations and Keep/Undo controls preserving native `Ctrl/Cmd+Z` undo via `executeEdits()`. In the Interviewer Console, clicking `file:<path>:L<n>`, `run:<id>`, or `chat:<id>` jumps directly to Live Replay, selecting the frozen `SUBMIT` snapshot and highlighting/scrolling to the cited line, run, or message (and clearing line highlights upon switching files/snapshots).
- **Hidden Phase Merging (`ACTIVE`-only)**: `REVEAL_PHASE` locks the `ACTIVE` session row in a transaction (`409` if not `ACTIVE`), creates missing files or updates originally `readOnly` files only, never overwrites candidate-edited files, and reports any `skippedFiles`.

## 2.9 Code Execution Sandbox & Multi-Language Adapters
1. **Multi-Mode Isolation (K8s Pod / Docker / Local Fallback) & Fail-Closed Gate**:
   - **Kubernetes Mode (`SANDBOX_MODE=k8s` or `auto` when `KUBERNETES_SERVICE_HOST` / `K8S_API_URL` is set)**: Calls the Kubernetes REST API directly via mounted ServiceAccount credentials into namespace `ais-sandbox` (paired with deny-all `NetworkPolicy`, `restricted` PSS, and a 10-minute GC `CronJob` running in `ai-coding-studio`). Packs files into a single-use `ConfigMap` using POSIX PAX extended headers (supporting up to 200-char paths without truncation) and launches a hardened ephemeral Pod (`restartPolicy: Never`, `automountServiceAccountToken: false`, `runAsNonRoot: true`, `readOnlyRootFilesystem: true`, `capabilities.drop: ["ALL"]`, `seccompProfile: RuntimeDefault`; limits `256Mi`/`500m`/`64Mi` emptyDir for Python/TypeScript and `512Mi`/`2000m`/`256Mi` emptyDir + `GOMAXPROCS=2` for Go, using multi-arch `@sha256:` pinned images configurable via `SANDBOX_IMAGE_*` and optional pre-warmed `/opt/gocache` from `deploy/sandbox-go.Dockerfile`) with a random Pod name independent of `runNonce`. Separates startup/scheduling timeout from execution timeout (started on `Running`, defaulting to `12s` for Python/TypeScript and `30s` for Go unless overridden by `SANDBOX_TIMEOUT_MS`), captures up to 2 MiB of raw container logs (switching to a 64 KiB head + 1 MiB byte-exact ring-buffer tail + nonce-marker sideband once exceeded, while Python/Node runners enforce a complete-line 768 KiB serialized marker budget prioritizing failing cases and signaling any omitted cases explicitly, and formatting display logs as a 32 KiB head + 32 KiB tail summary), classifies `OOMKilled`/exit `137`/ephemeral-storage eviction as `TIMEOUT` (prepending resource-limit notice to `stderr`), and classifies unschedulable `Pending`, `ImagePullBackOff`, `StartError`, node-pressure eviction, `404`/API `5xx`, and log-fetch failures as `UNAVAILABLE`.
   - **Docker Mode (`SANDBOX_MODE=docker` or local `auto`)**: Runs pinned multi-arch `@sha256:` images (overridable via `SANDBOX_IMAGE_*`, seeding `/work/.gocache` from `/opt/gocache` when present) with `--name ais-run-<randomId> --user <uid>:<gid> --network=none --cap-drop=ALL --security-opt=no-new-privileges`, `--memory=256m --memory-swap=256m --cpus=0.5 --pids-limit=64` for Python/TypeScript (`--memory=512m --memory-swap=512m --cpus=2 --pids-limit=128` + `GOMAXPROCS=2` for Go compilation), `HOME/GOCACHE/GOPATH=/work`, `docker rm -f` cleanup in `finally` and on timeout, exit `137 -> TIMEOUT` (prepending resource-limit notice; child-process OOM inside Go/TS may surface as `FAILED`/`ERROR`, a documented limitation), and exit `125/126/127` classified authoritatively via `docker inspect` (`.State.StartedAt` / `.State.Error`: never-started or daemon/OCI error -> `UNAVAILABLE` and image cache invalidation; started container exiting 125–127 cleanly -> candidate `ERROR`).
   - **Fail-Closed Gate**: `NODE_ENV=production` enforces isolated execution by default without silent fallback; `SANDBOX_REQUIRE_ISOLATION=true` or `SANDBOX_REQUIRE_DOCKER=true` blocks local fallback unconditionally across all environments; `local-fallback` is permitted only in non-production development or with explicit `SANDBOX_MODE=local-fallback` + `AIS_ALLOW_TRUSTED_LOCAL_FALLBACK=true`.
2. **File Layering & Anti-Forgery Marker**: Files write in strict order: candidate files -> immutable test files -> immutable nonce-tagged runner script (`_ais_runner.*` reserved and rejected from candidate writes). Parser accepts only lines matching the run's random `runNonce`, rejects premature exits / unfinished started tests / missing official test files / unrecovered Go panics as `ERROR`, and requires `total > 0 && passed === total && exitCode === 0` for `PASSED` (with the explicit exception of filtered single-test Go runs whose matched package passes cleanly while an unrelated package fails to build).
3. **Exact Single-Test Filtering (Zero Substring Fallback)**:
   - Frontend sends full test identifiers; `sanitizeTestNameFilter()` rejects unsafe characters (up to 1,024 chars to cover max-length paths and test names), transports Python/TypeScript filters losslessly via JSON-encoded env vars (`AIS_TEST_FILTER_JSON`, preserving meaningful whitespace and unpaired surrogates without shell interpolation), and both executors fail closed (`ERROR`) if any returned case identifier does not match the requested exact filter.
   - **Python**: Encodes surrogate-containing, shorthand-shaped (`< 2` dots), or reserved-prefix test IDs injectively (`ais-u:` escaping) so every Python test identity is collision-free across JSON/UTF-16/UTF-8 round-trips and disjoint from shorthand filters while leaving ordinary Unicode full IDs unchanged; full IDs (`ais-u:`, `_ais_test_`, or `>= 2` dots) require exact equality with zero suffix fallback, while shorthand filters (`method` or `Class.method`) match only unique unencoded method or class-method identities (ambiguity and zero-match return `ERROR`); custom `AisTestResult` overrides `addSubTest` and `stopTest` so failing `subTest` marks `FAILED`.
   - **TypeScript / JS**: Executes each official entry file via its own `node:test` `run()` invocation so helper-registered tests are always attributed to their authoritative official entry file (`<relFile>::<testName>`, with `::` reserved and rejected from workspace file paths across all ingestion paths), targets only the selected official file (rejecting empty qualified names such as `<relFile>::` and reporting missing official manifest files or root `after()` hook failures as `ERROR`), and combines Node's native `testNamePatterns` exact case-sensitive anchored regex (`^...$`) with exact top-level (`nesting === 0`) event validation (preserving native ESM/CJS, callback `(t, done)` arity, async suites, `.only`/`.todo` semantics, punctuation-rich test names, tests named after their own file, and all `node:test` exports). If an exact filter matches duplicate top-level tests (within one file or across files via a bare filter, including `todo` or dynamically skipped duplicates) or triggers an unrelated top-level suite due to a nested same-name collision, the runner reports an explicit ambiguity `ERROR` rather than a false pass; zero-match likewise returns `ERROR`.
   - **Go**: Preserves package-qualified test identities (`<importPath>::<TestName>`) and resolves package-qualified filters strictly against workspace-relative directories (`"."` or `"./<subdir>"`) containing official test files under `go.mod` (blocking stdlib/external package targets such as `errors::TestIs`), executing `["test", "-vet=off", "-json", "-run", regex, pkgTarget]` with exact case-name (and parent-subtest) verification, rejecting ambiguous bare filters that match multiple packages as `ERROR`, and failing closed (`ERROR`) if the structured `-json` event stream exceeds the 2 MiB capture limit.

## 2.10 Six-Stage Hybrid Evaluation & Decision Pipeline
1. **Claim & Frozen Read**: Atomically claims `EVALUATING`, bumps `evaluationEpoch`, sets 5-minute `evaluationLeaseUntil` (renewed every 60s), and loads the frozen `SUBMIT` snapshot, `revealedPhaseIds`, and frozen `evaluatorModel`.
2. **Phase Applicability & Sandbox Runs**: Filters hidden tests and rubric dimensions via `filterApplicableByPhases()` and `getApplicableRubric()` (`RubricSchema` enforces >= 1 base dimension; empty applicable hidden tests record `0/0` without falling back to unrevealed tests). Executes visible and applicable hidden suites against frozen files; any `UNAVAILABLE` result aborts to `EVALUATION_FAILED` so outages never score as candidate failure.
3. **Injection-Hardened Prompting**: Evaluator has zero tools; untrusted diffs and chat transcripts are wrapped in `<untrusted_candidate_diff>` and `<untrusted_chat_transcript>`; neutral telemetry (`largePasteCount`, `tabBlurCount`) is stripped from the LLM scoring prompt.
4. **Structured Output & Repair**: Calls frozen evaluator model expecting strict `AiEvaluationOutputSchema` JSON, with up to 1 automatic format-repair retry.
5. **Snapshot-Bound Evidence Verification & Deterministic Scoring**: `verifyEvidenceRefs()` validates `run:<id>`, `chat:<id>`, and `file:<path>:L<n>` against frozen snapshot line bounds and requires >= 1 concrete artifact citation (bare `metric:` alone marks `insufficientEvidence: true`). `computeAiWeightedScore()` computes deterministic 0-100 scores over applicable renormalized weights, returning `null` if any applicable dimension has `insufficientEvidence: true`.
6. **Epoch-Guarded Commit & Decision Lock**: Commits `REVIEWED` + `EvaluationReport` and clears lease atomically conditioned on `status === EVALUATING && evaluationEpoch === epoch`. Decision submission strictly requires `expectedEvaluationEpoch` (`400` if omitted, `409` on mismatch) and locks `DECIDED` atomically (supporting manual completion from `EVALUATION_FAILED`).

## 2.11 Brand Security, Offline Export & Analytics Aggregation
- **Branding**: `BrandConfig` loads server-side in `layout.tsx` to inject CSS variables without flicker; hex colors match `/^#[0-9a-fA-F]{6}$/`; logos allow `https://`, `http://`, relative `/`, or `<= 256 KB` PNG/JPEG/WebP Data URIs (blocking `javascript:` and scriptable SVG).
- **Offline HTML / Markdown Export**: Uses frozen `SUBMIT` snapshot when submitted+; `formatPacketAsHtml()` applies `escapeHtml()` to all untrusted strings, embeds strict CSP (`default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: https: http:;`), embeds uploaded logos as Data URIs, and falls back to organization monogram on `onerror` for remote URLs offline. Both formats render full rubric state including `Revealed Phases`, `N/A (Phase Unrevealed)`, `Insufficient evidence`, and manual override scores.
- **Analytics Aggregation**: `/api/admin/analytics` computes completion rate over `startedAt !== null` (including `EVALUATION_FAILED`), per-problem hidden pass rate via case totals (`hiddenPassedSum / hiddenTotalSum`, excluding `sandboxUnavailable`), and human-AI delta excluding sessions where `aiWeightedScore === null`.

- **Standardized Exercise Injection & Reusable Rubric Templates**:
  - `exercises/_rubrics/*.json` defines versioned organization rubric templates (`backend-systems`, `infra-reliability`, `algorithms-data-structures`, `fullstack-api`) validated by `RubricTemplateSchema` and served via `GET /api/admin/rubrics`.
  - Every authoring path — `POST /api/admin/problems`, `PATCH /api/admin/problems/[id]`, `POST /api/admin/problems/import` (with `?dryRun=1` preview and `rubricRef` resolution), `GET /api/admin/problems/[id]/export`, `scripts/sync-exercises.ts` (compiled via `esbuild` into zero-`tsx` `scripts/sync-exercises.mjs` in production containers), and `scripts/validate-exercises.ts` (verifies starter fails visible tests and `reference-solution/` passes visible + hidden suites) — delegates directly to the single canonical `normalizeAndValidateExercise()` contract in `@ais/shared` (strict path hygiene, unique paths, >= 1 editable starter file, valid `phaseId` references, Go `go.mod` check, 100%-weighted rubric with >= 1 base dimension) and canonical SHA-256 hash comparison so unchanged exercises never bump `version`.
- **Execution Run Scope & Process Telemetry Boundary**:
  - `runEvaluationPipeline()` persists both `VISIBLE_EVAL` and `HIDDEN_EVAL` runs bound to `evaluationEpoch`, bounds evaluated process telemetry (`timeline`, `aiMessages`, practice `runs`) strictly to `submitSnapshot.seq`, includes revealed read-only phase files in the diff baseline, passes `revealedPhaseBriefs` and `followUpPrompts` to the evaluator, records `visibleStatus`, `hiddenApplicable`, and `hiddenStatus` (preventing applicable hidden `TIMEOUT`/`0/0` runs from ever scoring 100% or falling back to visible pass rate), and clears stale AI prose and metrics on failure or rerun claim. Automatic recovery only claims `SUBMITTED`/`TIMED_OUT` (never auto-retrying `EVALUATION_FAILED` or overwriting `REVIEWED` unless explicitly requested via `RERUN_EVALUATION`).

## 2.12 Verification & Traceability
See [03-design-verification.md](./03-design-verification.md) for the AC-01 to AC-11 audit matrix and residual risks, and [05-verification-report.md](./05-verification-report.md) for live automated test results.
