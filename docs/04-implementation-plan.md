# Implementation Plan

- **Upstream Documents**: [01-prd.md](./01-prd.md), [02-design.md](./02-design.md), [03-design-verification.md](./03-design-verification.md)
- **Live Verification Report**: [05-verification-report.md](./05-verification-report.md)

---

## 1. Dependency-Ordered Delivery Workstreams

Each workstream contains only essential deliverables, upstream dependencies, and exit gates, supporting both lightweight local operation and multi-replica cloud Kubernetes deployment without Redis or Kafka.

| Order | Workstream | Dependencies | Core Deliverables (Modules) | Exit Gate |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Domain Contracts & Data Model** | None | `packages/shared` (Zod schemas, optional `phaseId`, base-dimension constraint, frozen model configs, state machine, applicability filtering & renormalized scoring, line-level diff & security validators) + `apps/web/prisma/schema.prisma` (`evaluationEpoch`, `evaluationLeaseUntil`, `activeChatTurnToken/ExpiresAt`, `consentAcceptedAt`, nullable `aiWeightedScore`) + `scripts/prisma-prepare.mjs` dual-DB helper | `npm test -w @ais/shared` green; covers AC-08 and AC-10 domain rules |
| **2** | **Team Accounts, Session Lifecycle & Cross-Replica Consistency** | 1 | `/admin/users` & `/api/admin/users` (row-locked last-admin protection, audit-safe deletion, password-reset cookie revocation), split `/api/health` (`?live=1` liveness vs DB+schema readiness), object-level session ownership & private note isolation, single-transaction `freezeSubmissionAndCreateSnapshot()`, DB-ordered gap-free SSE catch-up with cross-pod presence/binding sync, periodic 30s expired-lease recovery + active lease renewal | `apps/web/test/security-dto.test.ts` green; covers AC-01 to AC-04 and AC-11 core logic |
| **3** | **Multi-Mode Sandbox (K8s Pod / Docker / Local) & AI Orchestration** | 1 | `packages/sandbox` (K8s ephemeral Pod executor `k8s-executor.ts` with independent Pod suffix, PAX tar, head/tail log preservation, separate startup/execution deadlines & whole-second/observed-running timeout enforcement; Docker Fail-Closed with async retryable `docker rm -f` cleanup, exit `137 -> TIMEOUT` with resource-limit notice in `stderr` header, `125/126/127` classified via async `docker inspect` daemon state and K8s infra errors -> `UNAVAILABLE`; per-run random nonce; exact Python/TS/Go single-test matching) + `packages/ai` (AES-256-GCM, context compaction, secret redaction) + local + DB lease AI turn mutual exclusion & joint token budget clamping | `npm test -w @ais/sandbox` and `npm test -w @ais/ai` green; covers Mock K8s API, exact/zero-match tests, Fail-Closed, and redaction |
| **4** | **Hybrid Evaluation, Manual Fallback & Decision Locking** | 2, 3 | `runEvaluationPipeline()` (reads frozen `SUBMIT` snapshot, 60s lease renewal, phase-scoped filtering without falling back to unrevealed tests, `UNAVAILABLE -> EVALUATION_FAILED`, epoch-guarded atomic commit & resubmission re-trigger) + `verifyEvidenceRefs()` (snapshot line bounds & concrete artifact citation gate) + `decision/route.ts` (`expectedEvaluationEpoch` enforcement, atomic `DECIDED` lock, `EVALUATION_FAILED` manual completion) | Covers AC-08 and AC-10 scoring and evaluation invariants |
| **5** | **UI/UX Refinements, Cloud-Native Packaging & E2E Validation** | 2, 3, 4 | Three-role UI (resizable split-pane IDE, safe `MarkdownContent` renderer, submit confirmation modal, clickable evidence deep-link jumps, Monaco inline diff, Follow Candidate, Team & Branding views), `Dockerfile` (self-contained `/opt/prisma-cli` + `scripts/bootstrap-db.mjs` + `docker-cli`), `docker-compose.yml` (strict required secrets, `PGDATA`, `db-init`, shared `AIS_SANDBOX_TMPDIR` mount), `deploy/k8s/` Kustomize manifests (`00`–`06` incl. `ais-sandbox` Deny-All `NetworkPolicy`, `04b-db-init-job.yaml`, `05b-sandbox-gc-cronjob.yaml`), offline HTML exporter, Playwright multi-role & concurrent multi-session E2E tests, refreshed demo GIF/MP4 | `npm run build && npm run test:e2e` green; `docker compose config` & `kubectl kustomize deploy/k8s` clean |

---

## 2. Database Migration, Compatibility & Rollback Strategy
- **Local Development (SQLite, verified locally)**: Run `npm run db:push` to sync schema and `npm run db:seed` to initialize local sample data.
- **Container / Cloud Production (PostgreSQL + K8s / Docker Compose)**:
  1. **Initial Bootstrap**: `Dockerfile` runs `PRISMA_PROVIDER=postgresql node scripts/prisma-prepare.mjs` at build time, bundles single-source `scripts/sync-exercises.ts` via `esbuild` into zero-`tsx` `scripts/sync-exercises.mjs`, and copies `/opt/prisma-cli` and `scripts/bootstrap-db.mjs` into the runner image. Fresh Docker Compose (`db-init`) and Kubernetes (`deploy/k8s/04b-db-init-job.yaml`) clusters execute schema sync, idempotent initial Admin bootstrap, and idempotent exercise catalog sync automatically.
  2. **Versioned Production Migrations (Recommended for Ongoing Releases)**: For databases previously managed via `db push`, first create a baseline migration matching the **pre-upgrade** production schema and mark only that baseline applied (`node /opt/prisma-cli/node_modules/prisma/build/index.js migrate resolve --applied <baseline_migration> --schema=apps/web/prisma/schema.prisma`), then generate separate incremental migrations against a **dev/staging** PostgreSQL instance (`PRISMA_PROVIDER=postgresql node scripts/prisma-prepare.mjs && npx prisma migrate dev --schema=apps/web/prisma/schema.prisma --name <change>`), commit `apps/web/prisma/migrations` (never run `migrate dev` against production), back up production PostgreSQL, and execute `node /opt/prisma-cli/node_modules/prisma/build/index.js migrate deploy --schema=apps/web/prisma/schema.prisma` in `04b-db-init-job.yaml` before rolling out the new application image.
  3. **Verification**: For fresh clusters, apply `deploy/k8s/`, wait for `ai-coding-studio-db-init` completion, verify `/api/health`, and run live three-language sandbox Pod smoke tests. For live production upgrades, always run the standalone migration Job and wait for completion **before** updating `deployment/ai-coding-studio` (see [deploy/README.md](../deploy/README.md#3-cloud-kubernetes-cluster-multi-replica--isolated-ephemeral-sandbox-pods) step 4).
- **Compatibility & Rollback**: Prefer additive nullable/defaulted columns for schema evolution so rolling back application replicas stays backward-compatible; restore pre-release backups if an irreversible migration occurs.

---

## 3. Key Operational Risks & Mitigations
| Risk | Trigger Signal | Minimal Mitigation |
| :--- | :--- | :--- |
| Missing language container images or unschedulable cluster | Sandbox returns `UNAVAILABLE` | Fail-Closed refuses silent downgrade; pre-pull `python:3.12-alpine`, `node:22-alpine`, `golang:1.23-alpine` or expand cluster node pool |
| Application Pod crash during evaluation | Stranded `EVALUATING` session | Periodic 30s recovery transitions rows with expired `evaluationLeaseUntil` to `EVALUATION_FAILED` and emits SSE event for retry or manual completion |
| Orphaned sandbox Pods/ConfigMaps after Pod crash | Leftover objects in `ais-sandbox` | `deploy/k8s/05b-sandbox-gc-cronjob.yaml` runs every 10 minutes from `ai-coding-studio` with cross-namespace RBAC to purge managed objects > 10 minutes old |
| Upstream LLM outage or invalid API key | Frequent `AI_ERROR` events | Candidates see calm fallback notice and refunded turns; interviewers inspect redacted diagnostics; future sessions can switch to a healthy model profile |
| Legacy multi-phase problems missing `phaseId` annotations | Hidden tests not filtered on unrevealed phases | Unannotated tests/dimensions default to base scope; verify `hiddenTestPhases` in Git `exercise.json` manifests or per-file `hiddenTests[].phaseId` in imported `ExercisePackage` JSON (misplaced top-level `hiddenTestPhases` in JSON imports is rejected with HTTP 400) |

---

## 4. Quality Gates & Pre-Production Verification Checklist

### 4.1 Automated Pre-Merge Gates (Enforced in `.github/workflows/ci.yml`)
- **Automated CI & Pre-Merge Gates**:
  1. `npm run check:docs` — 4/4 automated hygiene checks pass (`ZERO_CJK`, `ZERO_VENDOR_BRANDING`, `ZERO_VERSION_TAGS`, `PRD_ZERO_TECH_LEAKS`).
  2. `npm run typecheck` — 0 TypeScript errors across all 4 packages (including `apps/web/test/**/*.ts`).
  3. `npm test` — 126/126 unit & adversarial tests pass (`@ais/shared`, `@ais/sandbox`, `@ais/ai`, `@ais/web`) under Vitest 5.
  4. `npm run exercises:validate` — 4/4 standardized exercises pass schema + starter-fail + base-only & phase-revealed reference-solution validation (Python, TypeScript, Go).
  5. `npm run build` — Prisma Client generation and Next.js optimized build across all 43 application routes.
  6. `npm run test:e2e` — 4/4 Playwright Computer-Use E2E suites pass (including standardized rubric templates, JSON import/export, multi-user concurrent multi-session isolation, and `/api/health`).
  7. `docker compose config --quiet` and `kubectl kustomize deploy/k8s` — configuration and manifest rendering pass.

### 4.2 Pre-Production Live Environment Gates (Covering `Partial` Items in `03-design-verification.md`)
- **Verified Locally on Live Containers & `kind` + Cilium eBPF Cluster (see `05-verification-report.md` §3)**:
  - Live Docker sandbox (`SANDBOX_MODE=docker`, `python:3.12-alpine`, `node:22-alpine`, `golang:1.23-alpine`): 4/4 exercises validated, `--network=none`, OOM `137 -> TIMEOUT`, exact filtering & crash handling.
  - Live `kind` (`v1.37.0`) + Cilium eBPF CNI (`v1.20.3`) + PostgreSQL 16 (`deploy/k8s/`): `04b-db-init-job.yaml` bootstrap + idempotent re-sync, 2/2 app replicas `/api/health`, `restricted` PSS enforcement, least-privilege RBAC, Cilium `sandbox-deny-all` `NetworkPolicy` egress blocking (internet, PostgreSQL, App Service, kube-apiserver, DNS), live 3-language ephemeral Pod runs + 6-stage hidden evaluation + decision lock, OOM `137 -> TIMEOUT`, zero leaked sandbox resources, `05b-sandbox-gc-cronjob.yaml` execution, and Playwright browser smoke test.
- **Remaining Staging / Cloud Pre-Cutover Gates**:
  - **Live Docker Compose Smoke**: Run `docker compose up --build` against an empty Postgres volume with required secrets and `AIS_SANDBOX_TMPDIR`, verify `db-init` exits `0`, and execute a real Python/TypeScript/Go test run inside a sibling Docker container.
  - **Multi-Node Cloud Kubernetes Staging**: Verify cloud metadata `169.254.169.254` blocking, multi-node cross-pod SSE delivery, HPA/PDB rollout behavior, Ingress TLS termination, managed PostgreSQL failover, and 20-concurrent-session latency against PRD §7 baselines.
  - **Additional Integration Tests**: Same-path `REVEAL_PHASE` conflict skip, concurrent save/submit interleaving, mid-evaluation resume + resubmission interleaving, live binding-reset SSE disconnect, post-`DECIDED` concurrent `409` rejection, and offline browser inspection of exported `viewer.html`.
