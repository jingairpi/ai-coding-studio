# AI Interview Studio — Product Requirements Document (PRD)

---

## 1. Product Overview

### 1.1 Problem Statement
Traditional coding interview platforms assume candidates write code alone without AI assistance. Modern software engineering has shifted to collaborating with AI across multi-file codebases to understand architecture, formulate implementation plans, modify code, review changes hunk by hunk, and diagnose test failures. Banning AI measures memorization rather than real engineering ability; allowing AI without recording the collaboration process destroys hiring signal-to-noise ratio.

### 1.2 First-Principles Product Axioms
This product is built around five core axioms to maximize **engineering evaluation signal-to-noise ratio**:
1. **Realistic Engineering Environment**: Supports multi-file projects in Python, TypeScript/JavaScript, and Go with real test execution, single-case debugging, a streaming AI assistant, Plan Mode, and hunk-level code diff review.
2. **Progressive Problem Disclosure**: Supports multi-phase interview problems where interviewers reveal follow-up requirements and files on demand; unrevealed material remains strictly hidden from both the candidate and the coding AI.
3. **Process and Outcome Together**: Persists key code snapshots, AI prompts and accept/reject decisions, test executions, and interview events to form a replayable, offline-reviewable hiring record.
4. **Controlled Fairness and Strict Isolation**: Candidate code runs inside a restricted isolated environment; hidden evaluation tests, unrevealed phases, scoring rubrics, and model credentials are strictly invisible to candidates and the coding AI; per-session AI usage budgets and policies are configurable.
5. **Human-AI Collaboration and Organization Customization**: Automated evaluation combines deterministic engineering facts with evidence-grounded rubric scoring and tailored debrief questions; final hiring decisions are always reviewed, optionally calibrated, and locked by an interviewer; application name, logo, and color theme are customizable per organization.

### 1.3 Success Metrics
- **Evidence Validity Rate**: Every published automated rubric dimension either cites verified, real evidence from the session's frozen submission or is explicitly marked "Insufficient evidence" and handed off for manual interviewer scoring; fabricated citation rate = 0%.
- **Zero Sensitive Leakage**: Zero cross-role disclosures of hidden tests, unrevealed phases, rubrics, private notes, or model credentials.
- **Resilient Session Continuity**: Zero loss of server-confirmed code saves across page reloads or brief disconnects.
- **Reviewer Efficiency**: Interviewers can replay the session, audit evidence-linked scores, calibrate overrides, and lock final decisions from a single console immediately after submission.

---

## 2. Product Scope & Boundaries

### 2.1 In Scope
- **Deployment and Organization Model**: Single-organization deployment supporting both lightweight local operation and high-availability cloud cluster deployment, serving multiple staff members conducting concurrent one-on-one live AI coding interviews.
- **Programming Languages**: Multi-file projects in Python, TypeScript/JavaScript, and Go.
- **AI Collaboration**: Built-in sidebar assistant (with visible workspace file context, Plan Mode, one-click apply, and hunk-level Keep/Undo review), configurable across major cloud LLM providers, private/local model endpoints, and a deterministic zero-cost demonstration mode.
- **End-to-End Workflow**: Organization team and role management, problem bank and weighted rubric management, session creation and bound invite links, lobby informed consent, real-time interviewer console, automated hybrid evaluation, manual overrides and decision locking, multi-format artifact export, and organization analytics.

### 2.2 Explicit Non-Goals
To avoid over-engineering, the following capabilities are explicitly out of scope:
- Multi-tenant SaaS organization isolation, billing, or self-serve public signup.
- Standalone calendar scheduling, automated rescheduling reminders, or candidate self-practice sandboxes.
- Multi-interviewer blind panel grading, hiring-committee multi-signoff workflows, or shadow observer roles.
- Complex white-labeling (custom domain routing, email template white-labeling) or multi-jurisdiction legal hold systems.

---

## 3. User Roles & Data Visibility Matrix

### 3.1 Role Responsibilities
| Role | Core Responsibilities |
| :--- | :--- |
| **Administrator** | Manage organization administrator and interviewer accounts, configure coding and evaluator models, customize organization branding (name, tagline, logo, colors), maintain multi-file problems and weighted rubrics, view organization analytics and calibration metrics, and manage policy-driven data retention and deletion. |
| **Interviewer** | Create and conduct interviews, share or reset candidate invites, monitor real-time presence and toggle Follow Candidate view, progressively reveal hidden phases, send follow-up prompts, extend time, end or resume interviews, record private timestamped notes, review evaluation reports, jump directly to cited evidence, adjust dimension scores, lock final hiring decisions, and export review packets. |
| **Candidate** | Join via a restricted invite link, review and accept lobby informed consent, read formatted problem briefs and edit multi-file workspaces, collaborate with the AI assistant and Plan Mode, review AI edits hunk by hunk (Keep/Undo), run full or single visible tests, and submit final solutions after confirmation. |

### 3.2 Data Visibility Matrix
| Data Category | Candidate | Coding AI | Assigned Interviewer | Administrator | Notes |
| :--- | :---: | :---: | :---: | :---: | :--- |
| Published problem, starter files, and revealed phases | Visible | Visible per context rules | Visible | Visible | Read-only files cannot be edited |
| Unrevealed hidden phase content | Hidden | Hidden | Visible | Visible | Strictly masked until revealed |
| Visible tests and execution output | Visible | Visible on demand | Visible | Visible | Scoped to current session |
| Hidden evaluation tests and results | Hidden | Hidden | Visible | Visible | Never exposed to candidates |
| Rubric and automated evaluation report | Hidden | Hidden | Visible | Visible | Never exposed to candidates |
| Private interviewer notes | Hidden | Hidden | Author only | Audit/admin access | Included in internal staff exports |
| Upstream model error diagnostics | Hidden | Hidden | Redacted only | Redacted only | Never contains raw secrets or keys |
| Full model credentials (API keys) | Hidden | Hidden | Hidden | Never readable after save | UI shows masked hint only |

> **Multi-User and Multi-Session Isolation Rules**: Administrators can manage organization member accounts (add interviewers/admins, change roles, or reset credentials; the platform prevents deleting one's own account or removing/demoting the last remaining administrator) and view all sessions across the organization. Multiple interviewers and candidates can run independent interview sessions concurrently with strict isolation of workspaces, test execution, AI budgets, real-time sync, and evaluations. Interviewers may access, control, export, and decide only their own assigned sessions (unauthorized access to other interviewers' sessions is rejected).

---

## 4. Core User Journeys

1. **Pre-Interview Setup**: Administrators configure team accounts, AI models, and organization branding, and maintain multi-file problems, hidden phases, test suites, and weighted rubrics via the UI or repository-synced exercise files.
2. **Creation and Invitation**: An interviewer selects a problem, coding model, evaluator model, and duration to create a session. The platform freezes the current problem, tests, rubric, and AI policy snapshots and generates a restricted invite link.
3. **Lobby and Start**: The candidate opens the invite link, binds their browser session, reviews the data collection and AI usage notice, explicitly consents, and starts the unified interview timer.
4. **Live Coding and Facilitation**:
   - The candidate reads the formatted problem brief, edits multiple files in resizable panels, collaborates with the AI assistant (including Plan Mode), applies code with hunk-level Keep/Undo review, and runs full or individual visible tests.
   - The interviewer monitors live online presence, toggles Follow Candidate view, reveals hidden follow-up phases on demand, sends follow-up prompts, extends time as needed, and captures private timestamped notes.
5. **Submission, Evaluation, and Decision**: When the candidate confirms submission, the timer expires, or the interviewer ends the interview, the workspace immediately freezes and asynchronous hybrid evaluation runs. The interviewer reviews deterministic metrics, evidence-linked rubric scores (clicking citations to jump directly to frozen code lines, test runs, or chat turns), debrief questions, and replay snapshots, applies optional score overrides with rationale, locks the final hiring decision, and exports the hiring packet.
6. **Recovery and Resilience**: Page reloads or brief disconnects preserve server-confirmed code and active progress. Before the final decision is locked, an interviewer can resume a mistakenly ended or timed-out session.

---

## 5. Functional Requirements & Cross-Cutting Business Rules

### 5.1 Interview Lifecycle & Timing Control
```text
Scheduled ──(candidate opens valid invite)──> Lobby
Lobby     ──(candidate accepts consent and starts)──> Active
Active    ──(candidate confirms submission)──> Submitted ──> Evaluating
Active    ──(timer reaches zero)──> Timed Out ──> Evaluating
Active    ──(interviewer ends early)──> Submitted ──> Evaluating
Submitted | Timed Out | Evaluating | Evaluation Failed | Reviewed ──(interviewer resumes before decision lock)──> Active
Evaluating ──(evaluation succeeds)──> Reviewed ──(interviewer locks decision)──> Decided
Evaluating ──(evaluation fails)──> Evaluation Failed ──(interviewer retries)──> Evaluating
Reviewed   ──(interviewer re-runs evaluation)──> Evaluating
Evaluation Failed ──(interviewer completes manual scoring and locks decision)──> Decided
```

- **Authoritative Timing and Freeze**: Authoritative server time governs expiration. Entering Submitted or Timed Out immediately freezes candidate edits, test runs, and AI prompts; duplicate clicks or concurrent submit/end/timeout triggers produce exactly one valid submission.
- **Final Edit Boundary**: The final submission reflects the server-confirmed workspace version. Before submitting, the workspace flushes all pending local edits and blocks submission with a clear retry prompt if any save fails.
- **Resume Rules**: Before entering Decided, an interviewer may resume sessions in Submitted, Timed Out, Evaluating, Evaluation Failed, or Reviewed states:
  - Resuming immediately invalidates any in-flight or prior automated evaluation so stale results can never overwrite the next attempt (prior audit history may be retained).
  - If remaining time has reached zero, resuming guarantees at least 5 minutes of remaining time (or a longer extension requested by the interviewer); if time remains, any requested extension is added on top.
- **Invite Binding and Reset**: First access binds the invite to the candidate's browser. If the candidate needs to switch devices, the interviewer can reset the binding, immediately invalidating the previous device's credentials and live connection.
- **Decision Lock**: Once Decided is locked, routine resume, score overrides, and resubmission are blocked.

### 5.2 Configurable AI Assistant & Dual-Track Budget Governance
- **Model Configuration and Independent Selection**: Administrators maintain multiple model profiles (major cloud LLMs, private/local compatible endpoints, and a deterministic zero-cost demonstration mode). Each session independently selects its coding model and evaluator model. Once created, a session freezes its model configuration and policy so subsequent admin edits do not alter in-progress interviews.
- **Streaming Delivery and Reconnect Continuity**: AI replies stream incrementally. If a candidate reloads or briefly disconnects mid-reply, the workspace resumes receiving the same in-flight response without losing content, regenerating, or double-charging turns. Only one in-flight AI turn is allowed per session at any time.
- **Separation of Context Window vs. Session Budget**:
  1. **Single-Turn Context Capacity**: When long conversations approach the single-turn context window threshold, earlier turns are automatically condensed into bounded excerpts while preserving the latest messages verbatim so collaboration continues smoothly.
  2. **Cumulative Session Budget**: Each session enforces configured caps on total AI turns and cumulative usage. Concurrent requests cannot bypass mutual exclusion or exceed the turn cap. Before each model call, output capacity is conservatively clamped against remaining budget, and further prompts are blocked once exhausted (exact provider billing may vary slightly across model providers). Upstream model failures refund the turn count; exhausting AI budget clearly notifies the candidate while allowing manual coding, testing, and submission to continue uninterrupted.
- **Strict Context Boundaries**: The coding AI receives only the published problem description, revealed follow-up phase requirements, admin-authored spoiler-free context, visible workspace file list (including read-only visible test files), active file, selected snippet, and latest visible test output. Hidden tests, unrevealed phases, interviewer guides, and rubrics are never exposed.
- **Role-Differentiated Error Experience**: When an upstream model fails (invalid key, quota exhausted, outage), candidates see only a calm generic unavailability notice; interviewers see redacted actionable diagnostics.

### 5.3 Multi-Language Problem Bank, Hidden Phases & Scoring Fairness
- **Problem Composition & Standardized Packages**: Supports Python, TypeScript/JavaScript, and Go. Each problem is authored through one standardized package structure containing multi-file starter code (with optional read-only protection and at least one editable file), spoiler-free assistant guidance, visible tests, hidden evaluation tests, optional progressive hidden phases (with title and attached files), optional interviewer guidance (never exposed to candidates), and a weighted rubric (weights must sum to 100%, with at least one base non-phase dimension and clear 1-4 anchors per dimension).
- **Reusable Rubric Templates & Portable Import/Export**: Administrators can apply reusable organization rubric templates (e.g., Backend Systems, Infrastructure & Reliability, Algorithms & Data Structures, Fullstack & APIs) or customize dimensions per problem, import/export portable problem packages with dry-run validation previews, and validate or sync version-controlled exercise repositories idempotently (bumping problem versions only when content changes).
- **Snapshot Freezing**: Creating a session freezes the full problem, tests, hidden phases, rubric, and AI policy so subsequent catalog edits never affect in-progress or historical interviews.
- **Progressive Reveal and Conflict Protection**:
  - Interviewers reveal specific hidden phases on demand while the interview is active; repeated reveals are idempotent.
  - Revealing phase files **never silently overwrites candidate-edited files** (only creates missing files or updates originally read-only briefing files, surfacing clear notices to both parties if any candidate-edited path was preserved).
- **Phase-Scoped Scoring Fairness**: When an interview concludes without revealing all optional phases, hidden tests and rubric dimensions tied to unrevealed phases are marked "Not Applicable" and excluded from the denominator; applicable dimension weights automatically renormalize to 100% so pacing differences never unfairly penalize candidates, and the report explicitly lists which phases were revealed.

### 5.4 Candidate Workspace, Plan Mode & Hunk-Level Diff Review
- **Multi-File Editing Experience**: Provides resizable split panes (problem/file explorer, code editor, bottom test runner drawer, and AI assistant sidebar with panel collapse toggles), structured rich formatting for problem briefs, multi-tab editing, automatic saving (flushing all pending edits before AI prompts, test runs, and submission), clickable file links, and a keyboard command palette. Applying AI code preserves native editor Undo.
- **Accidental-Submission Confirmation**: Clicking Submit displays a confirmation dialog summarizing remaining time, save status, and latest visible test results before freezing and submitting the workspace.
- **Plan Mode**: Candidates can toggle Plan Mode to request a structured engineering plan (recorded in the transcript) before applying code changes.
- **Hunk-Level Diff Review**: Applying an AI code suggestion highlights added and removed hunks inline with per-hunk and bulk Keep/Undo controls. Undoing hunks is recorded and subtly informs subsequent AI replies so the assistant respects rejected directions without repetitive prompting.
- **Exact Single-Case Test Execution**: Candidates can run either the entire visible suite or any individual visible test case. Single-case execution must match the exact target case; zero matches or ambiguous same-name collisions must report an explicit error and never be treated as passing.

### 5.5 Restricted Code Execution & Fail-Closed Security
- **Mandatory Isolation Gate**: Live candidate interviews and hidden evaluations must execute in an isolated environment with no external network access and strict CPU, memory, process, and time limits. Candidates cannot overwrite read-only files, hidden tests, or test runner scripts (extreme in-sandbox runtime tampering is mitigated by interviewer review of the submitted code and diffs).
- **Fail-Closed Without Silent Downgrade**: In production deployments, if the isolated execution environment is unavailable, execution must be explicitly refused with a clear notice — **never silently downgraded to unisolated host execution** — and infrastructure outages must never count as candidate test failures. Local unisolated fallback is permitted only in non-production local development and demos, or when an administrator explicitly enables a trusted local-fallback deployment override (which is always blocked whenever strict isolation is enforced).
- **Clear Outcome Classification**: Explicitly distinguishes Passed, Failed, Error (compile/syntax/zero-match), Timed Out (including memory/resource limit termination), and Unavailable (platform infrastructure outage). Oversized output is truncated with an explicit indicator.

### 5.6 Persistence, Replay & Offline Review Packets
- **Complete Process Persistence**: Chronologically persists code snapshots (initial, periodic, pre-run, post-AI-apply, and submission freeze), AI transcript and hunk-review decisions, visible and hidden test runs, neutral behavioral events, and private interviewer notes.
- **Multi-Format Export and Offline Usability**: Exports hiring packets in structured data, Markdown, and self-contained interactive single-page web reports reflecting current organization branding (name, colors, logo). Exported web reports must remain fully functional in a **completely offline environment** (uploaded logos embed directly; external logo URLs gracefully fall back to the organization monogram offline with no external script dependencies).

### 5.7 Hybrid Automated Evaluation, Evidence Verification & Human Decision
- **Separation of Deterministic Facts and Model Judgment**:
  - Deterministic logic computes objective metrics: visible/hidden test pass counts, code diff stats, elapsed duration, AI turns/usage/estimated cost, Plan Mode usage, hunk Keep/Undo counts, and neutral behavioral telemetry (large pastes, window switches).
  - The evaluator model scores each applicable rubric dimension from 1 to 4 against the frozen rubric, providing rationale, concrete evidence citations (test runs, chat turns, or frozen submission file lines), and tailored debrief questions.
- **Score Calculation and Evidence Gate**:
  - Weighted total score (0-100) is calculated deterministically: each applicable dimension converts via $\text{Dimension Percent} = \frac{\text{Score} - 1}{3} \times 100$ (1 maps to 0, 4 maps to 100), multiplied by its renormalized weight and rounded to one decimal place.
  - Every published dimension score must reference real, verified artifacts belonging to the session's frozen submission; dimensions lacking concrete artifact evidence are marked "Insufficient evidence" and excluded from automated totaling, requiring manual interviewer scoring before locking a decision. Fabricated citations must never be displayed.
- **Neutral Telemetry Guardrail**: Hunk Keep/Undo counts, large pastes, and window switches serve strictly as **neutral observational context** for interviewer follow-up and must never automatically penalize scores or label cheating.
- **Human Override and Final Accountability**: Automated evaluation is advisory only. Interviewers may override any dimension score (with optional rationale), observe real-time final score and human-AI delta recalculation, write summary and decision rationale, and lock the final hiring outcome (Strong Hire / Hire / Lean Hire / Lean No Hire / No Hire). If automated evaluation fails, interviewers may retry or complete manual scoring directly.

### 5.8 Real-Time Interviewer Console
- Provides a filterable overview of assigned interviews (or all organization interviews for administrators) and a session creation workflow.
- The single-session console provides: candidate online/offline indicator, Follow Candidate toggle (syncing active file when enabled, independent browsing when disabled), snapshot timeline replay, live AI transcript and test history, quick controls (copy invite link, reveal hidden phase, extend time, send follow-up, end/resume interview, reset binding, retry evaluation, export packets), private timestamped notes, and an above-the-fold evaluation and decision workbench where clicking any evidence citation jumps straight to the corresponding frozen code line, test run, or conversation turn.

### 5.9 Organization Analytics & Configurable Branding
- **Consistent Analytics Definitions**:
  - **Completion Rate**: Sessions reaching Submitted, Timed Out, Evaluating, Evaluation Failed, Reviewed, or Decided divided by all sessions that ever started (entered Active).
  - **Hire Rate**: Sessions decided as Strong Hire, Hire, or Lean Hire divided by all Decided sessions.
  - **Hidden Test Pass Rate**: Aggregated per problem across valid final submissions (excluding infrastructure outages) as total passed applicable hidden cases divided by total applicable hidden cases.
  - **AI Usage and Cost**: Tracks coding and evaluation usage/cost both separately and combined.
  - **Interviewer Calibration and Human-AI Alignment**: Displays per-interviewer average final score, decision breakdown, and average human-AI delta (excluding manually completed or incomplete-evidence sessions without an automated total).
- **Organization Branding**: Administrators configure organization name, tagline, logo (image URL or validated local upload), and four theme colors (primary, accent, app background, workspace background) with curated presets, custom pickers, live preview, and one-click reset; changes apply across login, staff console, candidate lobby and workspace, and exported offline reports.

---

## 6. Privacy, Informed Consent & Responsible Assessment

1. **Lobby Informed Consent**: Before starting, candidates are clearly informed that code snapshots, AI interactions, test executions, and basic window/paste activity are recorded for hiring evaluation and that code and prompts are sent to the organization's configured AI model provider. Explicit consent is required and timestamped before the interview begins.
2. **Data Retention and Deletion**: Administrators may delete expired sessions or honor deletion requests; deleting a session cascades across code files, snapshots, chat messages, test runs, notes, and evaluation reports.
3. **Credential and Export Boundaries**: Model credentials are never displayed in plaintext after saving; exports are restricted to authorized staff and clearly labeled as internal hiring review packets.
4. **Human Final Authority**: Every hiring or rejection decision requires explicit confirmation by an authorized interviewer; the platform never executes automated rejections.

---

## 7. Non-Functional Quality Targets

Pragmatic quality baseline for single-organization local and cloud deployments:

| Quality Attribute | Target Baseline | Notes |
| :--- | :--- | :--- |
| **Concurrent Capacity** | At least 20 concurrent active sessions (1 candidate + 1-2 staff per session) | Covers autosave, live sync, streaming AI, and test runs |
| **Autosave Latency** | P95 <= 2 seconds to server confirmation after editing stops | Zero loss of confirmed saves across reload or brief disconnect |
| **Live Sync Latency** | P95 <= 2 seconds for interviewer/candidate state and controls | Reconnect catch-up completes within P95 <= 5 seconds |
| **Single-Test Feedback** | P95 <= 10 seconds for standard visible test execution | Includes queueing; runaway executions terminate automatically |
| **Submission & Evaluation** | Submission confirmed P95 <= 2 seconds; automated evaluation P95 <= 120 seconds | Submission never blocks on evaluation; failures support retry or manual scoring |
| **Access Isolation** | Zero cross-role disclosures of restricted data | Covers UI, live streams, AI context, error notices, and exports |
| **Offline Usability** | 100% core view availability for exported web reports without internet | Includes branding, code, chat, runs, and rubric evaluation |
| **Compatibility & Usability** | Latest two versions of major desktop browsers (Chrome, Edge, Safari, Firefox); keyboard-accessible key flows and non-color-only status cues | Preserves clean desktop coding ergonomics |

---

## 8. Scenario Acceptance Criteria

| ID | Scenario | Given / When | Observable Acceptance Result (Then) |
| :--- | :--- | :--- | :--- |
| **AC-01** | Strict Hidden Phase Isolation & Non-Overwriting Reveal | Session includes an unrevealed phase; candidate browses files, asks AI, and runs tests before reveal | Neither UI nor AI replies contain unrevealed phase info; after interviewer clicks Reveal, new phase files appear live without overwriting candidate-edited files |
| **AC-02** | Duplicate Submit & End Race | Candidate confirms submission repeatedly, or submits simultaneously with interviewer ending early | Exactly one valid submission and evaluation trigger occur; workspace immediately freezes; both views stay consistent |
| **AC-03** | Resume Isolation Against Stale Evaluation | Session is Evaluating or Reviewed (not Decided); interviewer resumes interview | Session returns to Active (with >= 5 minutes remaining if previously expired); stale/in-flight evaluations can never overwrite the next submission |
| **AC-04** | Immediate Revocation on Binding Reset | Candidate joined on Browser A; interviewer resets binding and candidate joins on Browser B | Browser A's live stream terminates immediately and all further edits/runs/chats are rejected; Browser B resumes cleanly with saved progress |
| **AC-05** | Streaming Reconnect & Dual-Track Budget | Candidate reloads mid-stream; or concurrent prompts are sent simultaneously | Reload resumes the same reply without data loss or double charging; concurrent prompts are serialized/rejected without exceeding turn limits; exhausted budget blocks further prompts; upstream errors refund turns without leaking diagnostics to candidates |
| **AC-06** | Exact Single-Test Execution | Problem has multiple similarly named visible tests; candidate runs one specific test | Only the selected test executes and reports accurately; zero matches or ambiguous same-name collisions return an explicit error rather than a false pass |
| **AC-07** | Isolated Runtime Outage (Fail-Closed) | Production strict isolation is active and isolated runtime is unavailable; candidate runs tests | Platform explicitly reports execution unavailable, never silently falls back to host execution, and never counts outage as candidate test failure |
| **AC-08** | Evidence Gate, Manual Fallback & Decision Lock | Evaluation produces cited scores (or fails requiring manual fallback); interviewer verifies/adjusts applicable dimensions and locks decision | Only verified citations appear; uncited dimensions mark "Insufficient evidence" and require manual score; overrides recalculate total and human-AI delta (blank when manual-only); once locked, resume/override/control actions are rejected |
| **AC-09** | Offline Branded Review Packet | Admin configures custom logo and colors; interviewer exports single-file web report and opens offline | Report renders with organization branding (uploaded logo embedded; remote URL falls back to monogram offline) with all tabs, code, transcript, runs, and scores fully browsable offline |
| **AC-10** | Phase-Scoped Fairness Renormalization | Problem has 70% base rubric + 30% phase-specific dimension and hidden tests; session ends without revealing that phase | Unrevealed hidden tests are excluded from denominator, unrevealed dimension marks "Not Applicable", and base dimension weights renormalize to 100% |
| **AC-11** | Multi-User Concurrent Multi-Session & Cloud HA Isolation | Admin creates multiple interviewer accounts; two interviewers concurrently run separate sessions for distinct candidates across single-node local or horizontally scaled cloud environments | Workspaces, test runs, AI turn sequencing, live updates, and evaluations remain completely isolated; cross-interviewer read/control/export access is denied; horizontally scaled operation never drops live session updates or prematurely terminates active evaluations |
