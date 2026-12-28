# syntax=docker/dockerfile:1.7
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
WORKDIR /app

ARG PRISMA_PROVIDER=postgresql
ENV PRISMA_PROVIDER=${PRISMA_PROVIDER}
ENV NEXT_OUTPUT_STANDALONE=true
ENV NEXT_TELEMETRY_DISABLED=1

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY packages/sandbox/package.json packages/sandbox/package.json
COPY packages/ai/package.json packages/ai/package.json
COPY apps/web/package.json apps/web/package.json

RUN npm ci

COPY packages packages
COPY apps/web apps/web
COPY exercises exercises
COPY scripts scripts

# Switch Prisma datasource for container target (default: postgresql), build standalone server,
# and bundle single-source sync-exercises.ts -> sync-exercises.mjs (zero tsx needed in runner)
RUN node scripts/prisma-prepare.mjs && \
    npm run build -w @ais/web && \
    npx --no-install esbuild scripts/sync-exercises.ts --bundle --platform=node --format=esm --external:@prisma/client --outfile=scripts/sync-exercises.mjs

# Install self-contained Prisma CLI matching the exact locked @prisma/client version for db-init / migrations
RUN PRISMA_VER="$(node -p "require('./node_modules/@prisma/client/package.json').version")" && \
    mkdir -p /opt/prisma-cli && \
    npm install --prefix /opt/prisma-cli --no-save --omit=dev "prisma@${PRISMA_VER}"

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3100
ENV HOSTNAME=0.0.0.0
ENV NEXT_TELEMETRY_DISABLED=1

# openssl for Prisma engine; docker-cli for single-VM Docker Compose sandbox mode (unused on K8s)
RUN apk add --no-cache openssl docker-cli

COPY --from=builder /app/apps/web/.next/standalone ./
COPY --from=builder /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder /app/apps/web/prisma ./apps/web/prisma
COPY --from=builder /app/exercises ./exercises
COPY --from=builder /app/scripts/bootstrap-db.mjs ./scripts/bootstrap-db.mjs
COPY --from=builder /app/scripts/sync-exercises.mjs ./scripts/sync-exercises.mjs
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma
COPY --from=builder /opt/prisma-cli /opt/prisma-cli

USER node
EXPOSE 3100

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:3100/api/health?live=1" || exit 1

CMD ["node", "apps/web/server.js"]
