#!/usr/bin/env node
/**
 * Switches apps/web/prisma/schema.prisma datasource provider between "sqlite" (local dev)
 * and "postgresql" (Docker / Kubernetes cloud deployment) cleanly.
 *
 * Usage:
 *   PRISMA_PROVIDER=postgresql node scripts/prisma-prepare.mjs
 *   PRISMA_PROVIDER=sqlite node scripts/prisma-prepare.mjs
 */
import fs from "node:fs";
import path from "node:path";

const target = (process.env.PRISMA_PROVIDER || "sqlite").trim().toLowerCase();
if (target !== "sqlite" && target !== "postgresql") {
  console.error(`Unsupported PRISMA_PROVIDER="${target}". Use "sqlite" or "postgresql".`);
  process.exit(1);
}

const schemaPath = path.resolve(process.cwd(), "apps/web/prisma/schema.prisma");
const content = fs.readFileSync(schemaPath, "utf8");
const updated = content.replace(
  /(datasource\s+db\s*\{[\s\S]*?provider\s*=\s*")[^"]+(")/,
  `$1${target}$2`
);

if (updated === content) {
  console.log(`Prisma datasource already set to "${target}".`);
} else {
  fs.writeFileSync(schemaPath, updated, "utf8");
  console.log(`Updated Prisma datasource provider to "${target}" in ${schemaPath}`);
}
