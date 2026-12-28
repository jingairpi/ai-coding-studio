# Deployment Guide (Local, Docker Compose, and Cloud Kubernetes)

AI Interview Studio runs from a single codebase across **local developer laptops**, **single-VM Docker Compose**, and **multi-replica cloud Kubernetes clusters** (GKE, EKS, AKS, k3s, kind) supporting multiple concurrent interviewers and candidate sessions.

---

## 1. Local Development (SQLite + Local/Ollama/Cloud Models)

```bash
npm install
cp .env.example apps/web/.env
npm run db:push
npm run db:seed
npm run exercises:sync
npm run dev
```

Open `http://localhost:3100`.

---

## 2. Single-VM / Local Production-Like Stack (Docker Compose + PostgreSQL)

> **Security Note**: Single-VM Docker Compose mounts `/var/run/docker.sock` so the container can spawn isolated sibling sandbox containers via `docker-cli`. Pre-pull the language images on the host (`python:3.12-alpine`, `node:22-alpine`, `golang:1.23-alpine`). Production cookies are marked `Secure`, so expose Docker Compose behind a TLS reverse proxy (Caddy/Traefik/Cloud LB) whenever accessed over a non-localhost IP/hostname. For Kubernetes clusters, **never** mount `docker.sock` — use the native `deploy/k8s/` ephemeral Pod runner below.

```bash
# Generate strong secrets ONCE and persist them in .env.compose (gitignored & dockerignored;
# do NOT regenerate on restarts, or existing Postgres credentials and encrypted secrets break)
if [ ! -f .env.compose ]; then
  (
    umask 077
    cat > .env.compose <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 16)
SESSION_SECRET=$(openssl rand -hex 32)
APP_ENCRYPTION_KEY=$(openssl rand -hex 32)
BOOTSTRAP_ADMIN_EMAIL=admin@company.dev
BOOTSTRAP_ADMIN_PASSWORD=$(openssl rand -base64 24)
DOCKER_GID=$(stat -c '%g' /var/run/docker.sock 2>/dev/null || stat -f '%g' /var/run/docker.sock)
AIS_SANDBOX_TMPDIR=/tmp/ais-sandbox
EOF
  )
fi
mkdir -p /tmp/ais-sandbox && chmod 1777 /tmp/ais-sandbox

# Pre-pull pinned multi-arch sandbox images on the Docker host (matching packages/sandbox defaults)
docker pull python:3.12-alpine@sha256:3ed2b2d6f92e4b4fce1ae0ea0e6759f05799626387ec288962e947565ab7d3dc
docker pull node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
docker pull golang:1.23-alpine@sha256:383395b794dffa5b53012a212365d40c8e37109a626ca30d6151c8348d380b5f

# Start Postgres 16 + automatic schema push, Admin bootstrap & exercise sync (db-init) + App
docker compose --env-file .env.compose up --build -d
```

After initial sign-in as the bootstrapped Admin, configure an enabled real LLM model profile (`OPENAI`, `ANTHROPIC`, `GOOGLE`, or `OPENAI_COMPATIBLE`) in **Admin -> AI Models** before creating production sessions.

---

## 3. Cloud Kubernetes Cluster (Multi-Replica + Isolated Ephemeral Sandbox Pods)

### How Multi-User & Multi-Session Concurrency Works on Kubernetes
- **Stateless Web Replicas (`replicas: 2..6`)**: Any Pod can serve any Admin, Interviewer, or Candidate request. `livenessProbe` hits `/api/health?live=1` (process-only), while `readinessProbe` hits `/api/health` (verifies DB connectivity and initialized tables).
- **Zero External Brokers**: Cross-pod AI turn mutual exclusion (`activeChatTurnToken` / `activeChatTurnExpiresAt`, renewed every 30s) and evaluation worker ownership (`evaluationLeaseUntil`, renewed every 60s with 30s periodic expired-lease recovery triggered on active traffic/SSE) use atomic PostgreSQL row leases; SSE streams stay strictly ordered and gap-free across Pods because only ordered DB reads (`seq > lastSeq`) advance the stream cursor (with sticky-session Ingress cookies for low-latency same-pod wake-up and in-flight stream replay).
- **Native Ephemeral Sandbox Pods (`ais-sandbox` Namespace)**: No `/var/run/docker.sock` or privileged DinD required. Each candidate test run spawns a locked-down ephemeral Pod (`runAsNonRoot`, `readOnlyRootFilesystem`, `drop: ["ALL"]`, `RuntimeDefault` seccomp, `automountServiceAccountToken: false`) inside `ais-sandbox`, enforced by a deny-all `NetworkPolicy`, Pod Security Standards `restricted`, and a 10-minute garbage-collection `CronJob` (`05b-sandbox-gc-cronjob.yaml`) that removes any orphaned sandbox Pods or ConfigMaps if a web Pod terminates mid-run.

### Deployment Steps
1. **Build & push the container image** (automatically configures Prisma for PostgreSQL, bundles `/opt/prisma-cli`, `scripts/bootstrap-db.mjs`, and `scripts/sync-exercises.mjs` compiled via `esbuild`; use an immutable release tag or commit SHA rather than `:latest`):
   ```bash
   docker build --build-arg PRISMA_PROVIDER=postgresql -t ghcr.io/<your-org>/ai-coding-studio:1.0.0 .
   docker push ghcr.io/<your-org>/ai-coding-studio:1.0.0
   ```
   *(Optional)* To cut ephemeral Go test runs from ~6s cold compile down to ~1s, build and push the pre-warmed Go sandbox image and point `SANDBOX_IMAGE_GO` at its digest in `deploy/k8s/03-config-and-secret.yaml`:
   ```bash
   docker build -f deploy/sandbox-go.Dockerfile -t ghcr.io/<your-org>/ai-coding-studio-sandbox-go:1.23-alpine .
   docker push ghcr.io/<your-org>/ai-coding-studio-sandbox-go:1.23-alpine
   ```
2. **Configure secrets & image**:
   - Update `image:` in `deploy/k8s/04b-db-init-job.yaml` and `deploy/k8s/05-deployment.yaml` (pin immutable image tags or digests in production)
   - Set strong non-placeholder random secrets (do not leave `CHANGE_ME*`), matching `POSTGRES_PASSWORD` & `DATABASE_URL`, and `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` in `deploy/k8s/03-config-and-secret.yaml` (`04-postgres.yaml` reads `POSTGRES_PASSWORD` from the same Secret; for production HA, point `DATABASE_URL` to managed Cloud SQL / RDS and remove `04-postgres.yaml` from `kustomization.yaml`)
   - Update your hostname and `tls:` secret in `deploy/k8s/06-ingress.yaml`
   - After initial sign-in as the bootstrapped Admin, configure an enabled real LLM model profile (`OPENAI`, `ANTHROPIC`, `GOOGLE`, or `OPENAI_COMPATIBLE`) in **Admin -> AI Models** before creating production sessions (strict production blocks using `MOCK` as an evaluator unless `AIS_ALLOW_MOCK_EVALUATOR_IN_PROD=true`).
3. **Fresh cluster bootstrap**:
   ```bash
   kubectl apply -k deploy/k8s/
   kubectl -n ai-coding-studio wait --for=condition=complete job/ai-coding-studio-db-init --timeout=180s
   kubectl -n ai-coding-studio rollout status deployment/ai-coding-studio
   # In one terminal:
   kubectl -n ai-coding-studio port-forward svc/ai-coding-studio 3100:80
   # In a second terminal:
   curl http://127.0.0.1:3100/api/health
   ```
4. **Live production upgrade ordering (fail-fast migration barrier before Deployment rollout)**:
   Never roll out a new application Deployment image in parallel with an unfinished schema migration. Serialize production deployments in CI/CD (e.g., a single-concurrency deployment workflow) and run the following fail-fast sequence so any lookup error, non-terminal migration Job, or failed/timed-out migration immediately aborts before `deployment/ai-coding-studio` is touched:
   ```bash
   set -euo pipefail
   # 1) Abort if any existing db-init Job (including pre-upgrade unlabeled
   #    ai-coding-studio-db-init Jobs and newly labeled/timestamped Jobs) is non-terminal
   #    (missing Complete/Failed condition); keep stderr separate so any kubectl error aborts.
   job_states="$(kubectl -n ai-coding-studio get jobs -o jsonpath='{range .items[*]}{.metadata.name}|{.metadata.labels.app}={range .status.conditions[?(@.status=="True")]}{.type},{end}{"\n"}{end}')"
   if printf '%s\n' "$job_states" | grep -E '^(ai-coding-studio-db-init(-[0-9]+)?\|[^=]*|[^|]+\|ai-coding-studio-db-init)=' | grep -Ev '=(.*,)?(Complete|Failed),'; then
     echo "A migration job is still non-terminal; aborting upgrade." >&2
     exit 1
   fi
   # 2) Create a uniquely named migration Job and wait for completion FIRST
   JOB_NAME="ai-coding-studio-db-init-$(date +%Y%m%d%H%M%S)"
   sed "s/name: ai-coding-studio-db-init/name: ${JOB_NAME}/" deploy/k8s/04b-db-init-job.yaml | kubectl create -f - &&
     kubectl -n ai-coding-studio wait --for=condition=complete "job/${JOB_NAME}" --timeout=180s &&
     # 3) Only after migrations succeed, roll out the new application Deployment
     kubectl apply -f deploy/k8s/05-deployment.yaml &&
     kubectl -n ai-coding-studio rollout status deployment/ai-coding-studio
   ```
   Confirm your CNI enforces `NetworkPolicy` (e.g., Cilium, Calico, GKE Dataplane, AWS VPC CNI) so `ais-sandbox/sandbox-deny-all` blocks all egress from candidate Pods. Note that community Ingress NGINX maintenance ended in March 2026 — replace `deploy/k8s/06-ingress.yaml` with your cluster's maintained Ingress or Gateway API controller (preserving sticky session affinity and SSE streaming timeouts). For ongoing production releases using versioned migrations instead of `db push`, first generate a baseline migration from the **pre-upgrade** schema that already exists in production, mark only that baseline as applied (`node /opt/prisma-cli/node_modules/prisma/build/index.js migrate resolve --applied <baseline_migration> --schema=apps/web/prisma/schema.prisma`), then generate a separate incremental migration for any new schema changes (such as `ALTER TABLE "ExecutionRun" ADD COLUMN "testNameFilter" TEXT;`) against a staging PostgreSQL instance (`PRISMA_PROVIDER=postgresql node scripts/prisma-prepare.mjs && npx prisma migrate dev --schema=apps/web/prisma/schema.prisma --name <change>`), and execute `node /opt/prisma-cli/node_modules/prisma/build/index.js migrate deploy --schema=apps/web/prisma/schema.prisma` in `04b-db-init-job.yaml` before rolling out the new application image.
