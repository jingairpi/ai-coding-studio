#!/usr/bin/env node
/**
 * Automated repository documentation & hygiene check:
 *   - ZERO_CJK: no CJK characters anywhere in repo text files
 *   - ZERO_VENDOR_BRANDING: no hardcoded vendor-specific branding anywhere in repo text files
 *   - ZERO_VERSION_TAGS: no iteration/release labels (V1.x, V2.x, MVP, Iteration N, Stage 1..6, DV-xx) in docs
 *   - PRD_ZERO_TECH_LEAKS: docs/01-prd.md stays pure product requirements
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const SKIP_DIRS = new Set(["node_modules", ".next", ".git", "test-results", "playwright-report"]);
const BINARY_EXTS = new Set([".db", ".db-wal", ".db-shm", ".mp4", ".gif", ".png", ".jpg", ".ico", ".woff", ".woff2"]);

const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
const VENDOR_RE = new RegExp("neo" + "cloud", "i");
const VERSION_TAG_RE = /\b(V[12](?:\.\d+)?|MVP|Iteration\s*\d+|Stage\s*[1-6]|DV-0\d)\b/;
const PRD_TECH_RE =
  /(?:\b(?:Next\.js|Prisma|SQLite|PostgreSQL|Postgres|Docker|Kubernetes|K8s|Zod|Vitest|Playwright|Monaco|Tailwind|React|Node\.js|SSE|EventSource|HTTP|REST|JSON|JWT|HMAC|AES-256|scrypt|RBAC|SQL|multi-replica|tokenizer|cross-replica)\b|\/api\/[a-z0-9_/-]*)/i;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.isFile()) {
      if (BINARY_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
      out.push(full);
    }
  }
  return out;
}

const files = walk(repoRoot);
const cjkHits = [];
const vendorHits = [];
const versionHits = [];

for (const file of files) {
  const rel = path.relative(repoRoot, file).replace(/\\/g, "/");
  let txt;
  try {
    txt = fs.readFileSync(file, "utf8");
  } catch {
    continue;
  }
  if (CJK_RE.test(txt)) cjkHits.push(rel);
  if (VENDOR_RE.test(txt)) vendorHits.push(rel);
  if (rel.startsWith("docs/") || rel === "README.md") {
    txt.split("\n").forEach((line, idx) => {
      if (VERSION_TAG_RE.test(line)) {
        versionHits.push(`${rel}:${idx + 1}: ${line.trim().slice(0, 100)}`);
      }
    });
  }
}

const prdPath = path.join(repoRoot, "docs/01-prd.md");
const prdHits = [];
fs.readFileSync(prdPath, "utf8")
  .split("\n")
  .forEach((line, idx) => {
    const m = PRD_TECH_RE.exec(line);
    if (m) prdHits.push(`docs/01-prd.md:${idx + 1} (${m[0]}): ${line.trim().slice(0, 100)}`);
  });

console.log(`ZERO_CJK: ${cjkHits.length === 0 ? "PASS" : "FAIL"} (${cjkHits.length})`);
console.log(`ZERO_VENDOR_BRANDING: ${vendorHits.length === 0 ? "PASS" : "FAIL"} (${vendorHits.length})`);
console.log(`ZERO_VERSION_TAGS: ${versionHits.length === 0 ? "PASS" : "FAIL"} (${versionHits.length})`);
console.log(`PRD_ZERO_TECH_LEAKS: ${prdHits.length === 0 ? "PASS" : "FAIL"} (${prdHits.length})`);

if (cjkHits.length || vendorHits.length || versionHits.length || prdHits.length) {
  if (cjkHits.length) console.error("CJK hits:", cjkHits);
  if (vendorHits.length) console.error("Vendor branding hits:", vendorHits);
  if (versionHits.length) console.error("Version tag hits:", versionHits);
  if (prdHits.length) console.error("PRD tech leaks:", prdHits);
  process.exit(1);
}
