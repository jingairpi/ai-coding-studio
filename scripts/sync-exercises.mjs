#!/usr/bin/env node
/**
 * Idempotent, pure-Node exercise catalog synchronization CLI.
 * Runs cleanly in local dev, CI, and production containers (zero tsx required).
 *
 * Usage:
 *   node scripts/sync-exercises.mjs [--dir ./exercises] [--dry-run]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import {
  computeExerciseHash,
  loadAllExercises,
  validateNormalizedExercise,
} from "./exercise-loader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

if (!process.env.DATABASE_URL) {
  const localSqlite = path.join(repoRoot, "apps/web/prisma/dev.db");
  if (fs.existsSync(localSqlite)) {
    process.env.DATABASE_URL = `file:${localSqlite}`;
  }
}

function parseArgs(argv) {
  let exercisesDir = path.join(repoRoot, "exercises");
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--dir") {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) {
        throw new Error("--dir requires a directory path argument");
      }
      exercisesDir = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { exercisesDir, dryRun };
}

function hashExistingDbProblem(row) {
  try {
    const existing = {
      slug: row.slug,
      title: row.title,
      descriptionMd: row.descriptionMd,
      assistantContext: row.assistantContext,
      language: row.language,
      difficulty: row.difficulty,
      defaultDurationMin: row.defaultDurationMin,
      starterFiles: JSON.parse(row.starterFilesJson),
      visibleTests: JSON.parse(row.visibleTestsJson),
      hiddenTests: JSON.parse(row.hiddenTestsJson),
      hiddenPhases: JSON.parse(row.hiddenPhasesJson || "[]"),
      rubric: JSON.parse(row.rubricJson),
      defaultSystemPrompt: row.defaultSystemPrompt,
      defaultMaxAiTurns: row.defaultMaxAiTurns,
      defaultMaxAiTokens: row.defaultMaxAiTokens,
    };
    // Re-validate persisted DB payload so an invalid legacy record can never be
    // falsely treated as unchanged through hash equivalence during a correcting sync.
    validateNormalizedExercise(existing);
    return computeExerciseHash(existing);
  } catch {
    return null;
  }
}

async function main() {
  const { exercisesDir, dryRun } = parseArgs(process.argv.slice(2));
  const { templates, exercises } = await loadAllExercises(exercisesDir);
  console.log(
    `Validated ${exercises.length} exercise(s) and ${templates.size} rubric template(s) from ${exercisesDir}.`
  );

  if (dryRun) {
    for (const ex of exercises) {
      console.log(`  [dry-run] ${ex.slug} (${ex.language}, ${ex.difficulty}) hash=${computeExerciseHash(ex).slice(0, 12)}`);
    }
    return;
  }

  const prisma = new PrismaClient();
  try {
    const defaultModel =
      (await prisma.modelProfile.findFirst({
        where: { enabled: true, roleScope: { in: ["CODING", "BOTH"] }, provider: { not: "MOCK" } },
        orderBy: { createdAt: "asc" },
      })) ??
      (await prisma.modelProfile.findFirst({
        where: { enabled: true, roleScope: { in: ["CODING", "BOTH"] } },
        orderBy: { createdAt: "asc" },
      }));

    let created = 0;
    let updated = 0;
    let unchanged = 0;

    await prisma.$transaction(async (tx) => {
      for (const ex of exercises) {
        const incomingHash = computeExerciseHash(ex);
        const existing = await tx.problem.findUnique({ where: { slug: ex.slug } });

        if (!existing) {
          await tx.problem.create({
            data: {
              slug: ex.slug,
              title: ex.title,
              descriptionMd: ex.descriptionMd,
              assistantContext: ex.assistantContext,
              language: ex.language,
              difficulty: ex.difficulty,
              defaultDurationMin: ex.defaultDurationMin,
              version: 1,
              starterFilesJson: JSON.stringify(ex.starterFiles),
              visibleTestsJson: JSON.stringify(ex.visibleTests),
              hiddenTestsJson: JSON.stringify(ex.hiddenTests),
              hiddenPhasesJson: JSON.stringify(ex.hiddenPhases),
              rubricJson: JSON.stringify(ex.rubric),
              defaultCodingModelId: defaultModel?.id ?? null,
              defaultSystemPrompt: ex.defaultSystemPrompt,
              defaultMaxAiTurns: ex.defaultMaxAiTurns,
              defaultMaxAiTokens: ex.defaultMaxAiTokens,
            },
          });
          console.log(`  [+] Created "${ex.slug}" (v1)`);
          created += 1;
          continue;
        }

        const existingHash = hashExistingDbProblem(existing);
        if (existingHash === incomingHash) {
          console.log(`  [=] Unchanged "${ex.slug}" (v${existing.version})`);
          unchanged += 1;
          continue;
        }

        const next = await tx.problem.update({
          where: { slug: ex.slug },
          data: {
            title: ex.title,
            descriptionMd: ex.descriptionMd,
            assistantContext: ex.assistantContext,
            language: ex.language,
            difficulty: ex.difficulty,
            defaultDurationMin: ex.defaultDurationMin,
            starterFilesJson: JSON.stringify(ex.starterFiles),
            visibleTestsJson: JSON.stringify(ex.visibleTests),
            hiddenTestsJson: JSON.stringify(ex.hiddenTests),
            hiddenPhasesJson: JSON.stringify(ex.hiddenPhases),
            rubricJson: JSON.stringify(ex.rubric),
            defaultSystemPrompt: ex.defaultSystemPrompt,
            defaultMaxAiTurns: ex.defaultMaxAiTurns,
            defaultMaxAiTokens: ex.defaultMaxAiTokens,
            version: { increment: 1 },
          },
        });
        console.log(`  [~] Updated "${ex.slug}" (v${existing.version} -> v${next.version})`);
        updated += 1;
      }
    });

    console.log(
      `Exercise sync complete: ${created} created, ${updated} updated, ${unchanged} unchanged.`
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error("Exercise sync failed:", err);
  process.exit(1);
});
