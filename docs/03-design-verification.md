# Design Verification & Red-Team Audit — AI Interview Studio

- **Repository**: `github/ai-interview-studio`
- **Audited Artifacts**: [01-prd.md](./01-prd.md), [02-design.md](./02-design.md)

---

## 1. Threat & Failure Surface Verification

| Area | Threat / Failure Mode | Mandatory Control Implemented | Verification Method |
| :--- | :--- | :--- | :--- |
| **Sandbox / Path Traversal** | Candidate submits `../`, absolute paths, hidden test paths, read-only files, or `_ais_runner.*`. | `sanitizeWorkspacePath()` & `assertCandidateCanWritePath()` reject traversal, reserved names, read-only and hidden paths. Sandbox materializes candidate files before overwriting immutable test suites and runners. | `@ais/shared` & `@ais/sandbox` unit tests |
| **Single-Test Filter Injection** | Candidate sends shell metacharacters or regex DoS in `testNameFilter` (`; rm -rf /`, `$(...)`, malformed regex). | Strictly validate `testNameFilter` against `/^[A-Za-z0-9_.:/\- ]{1,160}$/`; pass via env var (`AIS_TEST_FILTER`) or `spawn()` argv array with literal/escaped matching (never shell interpolation). | `@ais/sandbox` unit test |
| **Hidden Phase Leakage** | Unrevealed `hiddenPhases` leaked via `/api/candidate/session`, `/api/candidate/files`, or Coding AI prompt. | Unrevealed phases remain strictly inside `problemSnapshotJson`; `toCandidateSessionDTO()` and `buildCodingPrompt()` omit unrevealed phase files until `phaseId` is recorded in `revealedPhaseIdsJson`. | `@ais/web` DTO security test + Playwright E2E |
| **Branding Logo / Color XSS** | Malicious `javascript:` URL, inline `<script>` inside uploaded SVG, or CSS injection via `primaryColor`. | Validate hex colors strictly against `/^#[0-9a-fA-F]{6}$/`; validate `logoUrl` as `https://`, `http://`, `/...`, or `data:image/(png|jpeg|webp);base64,...` (reject `javascript:` and raw `<script>` SVG payloads) and cap data URI size to 256 KB. | `@ais/shared` branding validation test |
| **Streaming Chat & Reconnect** | Page refresh during streaming LLM response drops tokens or leaks another session's stream. | `activeTurnStore` is keyed by `sessionId` and gated by `requireCandidateSession()`. `GET /api/candidate/chat?replay=1` only serves the authenticated candidate's own active turn. | Unit + E2E verification |
| **Upstream AI Error Leakage** | Provider error message containing internal URLs, quotas, or account hints displayed to candidate. | Candidate receives a sanitized availability message; raw diagnostic details are persisted exclusively in an `INTERVIEWER_ONLY` `AI_ERROR` timeline event and displayed in Interviewer Console. | API & E2E verification |
| **DB Concurrency & SSE** | Concurrent writes colliding on `(sessionId, seq)` or Next.js route bundle splitting EventEmitter singletons. | Atomic `lastSeq: { increment: 1 }` reservation, SQLite WAL + `busy_timeout=5000`, `globalThis` singletons, and 1.5s SSE DB catch-up poll. | Unit + multi-context E2E |
| **AI Budget Race** | Rapid concurrent chat requests bypassing turn/token caps. | Atomic conditional `updateMany` reserves 1 turn *before* upstream LLM call and refunds on pre-stream provider error. | Code audit + API verification |
| **End / Resume Race** | Candidate continuing edits/runs after interviewer clicks End Interview. | `END_INTERVIEW` atomically transitions status out of `ACTIVE`; all candidate mutations enforce `status === "ACTIVE"` server-side. `RESUME_INTERVIEW` is rejected once `status === "DECIDED"`. | State machine unit tests + E2E |

---

## 2. Verification Verdict
- **Status**: **PASS** — Every identified security, isolation, concurrency, and UX risk has an explicit structural defense and planned automated test.
