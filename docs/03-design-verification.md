# Stage 3: Design Verification & Red-Team Audit — AI Interview Studio

- **Repository**: `github/ai-interview-studio`
- **SDLC Stage**: Stage 3 (PRD -> Design -> `Design Verification` -> Implementation Plan -> Implementation -> Verification)
- **Audited Artifact**: [02-design.md](./02-design.md)

---

## 1. Verification Methodology
Before writing any implementation plan or code, the Stage 2 Architecture Design was systematically audited across six threat and failure surfaces:
1. **Sandbox & Filesystem Security** (path traversal, runner hijacking, secret leakage)
2. **RBAC & Information Leakage** (hidden tests, rubric, interviewer notes, API keys)
3. **Concurrency & State Consistency** (double-submit, timeline sequence races, AI budget races)
4. **Runtime & Environment Portability** (SQLite <-> PostgreSQL, Next.js module isolation, Node/Python/Go versions)
5. **UX & Real-Time Completeness** (candidate reception of live follow-ups & timer extensions)
6. **Evaluation Pipeline Resilience** (LLM malformed JSON, timeout/crash recovery)

---

## 2. Findings & Required Design Revisions (Backtrack to Stage 2)

| ID | Severity | Area | Finding / Failure Mode | Mandatory Remediation (Applied to `02-design.md`) | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DV-01** | **HIGH** | Sandbox / Path Traversal | Candidate could submit paths like `../secret.txt`, `/etc/passwd`, `tests/test_hidden.py`, or `_ais_runner.py` via `PUT /api/candidate/files` to escape the temp dir, overwrite hidden tests, or hijack the test harness. | Enforce strict `sanitizeWorkspacePath()` in `packages/shared` (reject `..`, absolute paths, null bytes, control chars, reserved `_ais_runner.*`, and any path marked `readOnly` or belonging to `hiddenTests`). In `packages/sandbox`, always write candidate files *first*, then overwrite with immutable test files and `_ais_runner.*`. | **Resolved** |
| **DV-02** | **HIGH** | DB Concurrency | Concurrent writes (e.g., candidate file autosave + interviewer adding note) reading `lastSeq` separately would collide on unique `(sessionId, seq)` in `TimelineEvent`. | Use atomic `interviewSession.update({ data: { lastSeq: { increment: 1 } }, select: { lastSeq: true } })` to reserve a unique monotonic `seq` before inserting `TimelineEvent`. Enable SQLite `WAL` mode + `busy_timeout=5000` on init for smooth local concurrency. | **Resolved** |
| **DV-03** | **HIGH** | Next.js SSE Delivery | In Next.js App Router, module-scoped EventEmitters can be instantiated separately across route bundles/HMR, causing live SSE pushes from `/api/candidate/*` to miss listeners on `/api/sessions/[id]/stream`. | Attach both `prisma` and `sessionEventBus` to `globalThis` (`__aisPrisma`, `__aisEventBus`). Additionally, include a lightweight 1.5s DB catch-up check (`seq > lastSentSeq`) inside the SSE stream loop so live updates remain reliable even across worker boundaries. | **Resolved** |
| **DV-04** | **MEDIUM** | AI Budget Race | Rapid parallel calls to `POST /api/candidate/chat` when 1 turn remains could bypass a non-atomic read-then-increment check. | Reserve 1 turn atomically *before* invoking the LLM via conditional `updateMany({ where: { id, status: 'ACTIVE', aiTurnsUsed: { lt: maxTurns }, aiTokensUsed: { lt: maxTokens } }, data: { aiTurnsUsed: { increment: 1 } } })`. Refund 1 turn if the upstream provider call errors before streaming starts. | **Resolved** |
| **DV-05** | **MEDIUM** | Candidate Live Sync | Stage 2 defined SSE for Interviewer Console, but omitted live delivery of `TIME_EXTENDED` and `FOLLOWUP_SENT` to the Candidate Workspace without manual page refresh. | Add `GET /api/candidate/stream` (authenticated via candidate cookie) strictly filtered to `visibility === 'ALL'` events (`TIME_EXTENDED`, `FOLLOWUP_SENT`, `STATUS_CHANGED`) with zero interviewer/evaluation data exposed. | **Resolved** |
| **DV-06** | **MEDIUM** | Node TS Sandbox Portability | Node 22 requires `--experimental-strip-types` for `.ts` files whereas Node 26 strips types natively; arbitrary `tsconfig` features (like `enum`/`namespace`) fail under type stripping. | Detect Node major version in `packages/sandbox` (pass `--experimental-strip-types` when major === 22, native on >=24) and author TS starter problems using clean erasable TypeScript syntax + `node:test` / `node:assert/strict` (zero external deps inside offline sandbox). | **Resolved** |
| **DV-07** | **MEDIUM** | Evaluation Non-Blocking & Recovery | Blocking `POST /api/candidate/submit` until LLM evaluation finishes risks HTTP timeouts with slow real LLMs; conversely, unhandled background errors could strand a session in `EVALUATING`. | `POST /api/candidate/submit` atomically transitions `ACTIVE -> SUBMITTED`, kicks off `triggerEvaluation(sessionId)` asynchronously with top-level `try/catch` (transitioning to `EVALUATION_FAILED` on unrecoverable error), and emits `EVALUATION_COMPLETED` via SSE. Interviewer Console also provides a "Retry Evaluation" action. | **Resolved** |

---

## 3. Security & Privacy Verification Matrix

| Attack Vector | Defense Layer | Verification Test Planned (Stage 6) |
| :--- | :--- | :--- |
| Candidate requests `/api/sessions/[id]` or `/api/admin/*` | Staff cookie guard rejects missing/candidate cookies with `401`/`403`. | Unit + Playwright negative auth test |
| Candidate reads hidden tests via `/api/candidate/session` or `/api/candidate/join` | `toCandidateSessionDTO()` allowlist projection strips `hiddenTests`, `rubricSnapshot`, `systemPrompt`, `notes`, `evaluation`. | Unit + API response assertion test |
| Candidate prompt-injects Coding AI to reveal hidden tests / rubric | Hidden tests and rubric are never passed into `buildCodingPrompt()` at all (structural isolation, not prompt-only). | Unit test asserting prompt payload never contains hidden test tokens |
| Second user opens an already-claimed invite link `/i/<token>` | `candidateBindingHash` cookie check returns `403` until Interviewer explicitly resets binding. | Playwright dual-context test |
| Candidate code prints `process.env` / `os.environ` inside sandbox | Docker `--network=none` + no host env passed; Local fallback passes minimal sanitized env (`PATH`, `HOME`, `TMPDIR`). | Sandbox unit test asserting secret env vars are absent |
| Candidate submits infinite loop (`while True: pass`) | Hard wall-clock timeout kills Docker container or detached local process group (`SIGKILL`) and returns `TIMEOUT`. | Sandbox unit test |
| Admin model API keys leaked via `/api/admin/models` GET | Serializer omits `encryptedApiKey` and returns only `hasApiKey: boolean` + `maskedKeyPreview`. | Unit + API test |

---

## 4. Stage 3 Verdict & Backtrack Confirmation
- **Result**: **PASS (with 7 revisions backtracked into `docs/02-design.md`)**.
- All High and Medium architectural risks have concrete, testable mitigations.
- Ready to apply revisions to `docs/02-design.md` and proceed to **Stage 4: Implementation Plan**.
